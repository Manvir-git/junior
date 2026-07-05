import os, time, json, subprocess, threading, sys
import numpy as np
import sounddevice as sd
import scipy.io.wavfile as wavfile
from pynput import keyboard

JUNIOR_DIR         = os.path.expanduser('~/.junior')
COMMAND_PATH       = os.path.join(JUNIOR_DIR, 'voice_command.json')
AUDIO_DIR          = os.path.join(JUNIOR_DIR, 'audio')
SAMPLE_RATE        = 16000
CHUNK_SIZE         = 1280
MAX_RECORD_SECONDS = 15
STT_SCRIPT         = os.path.join(os.path.dirname(__file__), '..', 'tools', 'stt_server.py')

os.makedirs(AUDIO_DIR, exist_ok=True)

# ── Persistent STT server — model warm before first command ──────────────────
_stt_proc  = None
_stt_ready = threading.Event()

def _start_stt():
    global _stt_proc
    _stt_proc = subprocess.Popen(
        ['python3', os.path.realpath(STT_SCRIPT)],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        text=True, bufsize=1,
    )

    def _read_stderr():
        for line in _stt_proc.stderr:
            msg = line.strip()
            if msg and 'Warning' not in msg and 'UserWarning' not in msg:
                print(f'[stt] {msg[:120]}', file=sys.stderr)

    def _read_stdout():
        for line in _stt_proc.stdout:
            text = line.strip()
            if text == 'READY':
                _stt_ready.set()
                print('[stt] model warm and ready')
                continue
            if _pending:
                cb = _pending.pop(0)
                cb(text)

    threading.Thread(target=_read_stderr, daemon=True).start()
    threading.Thread(target=_read_stdout, daemon=True).start()

_pending = []

def transcribe(wav_path):
    """Send wav path to persistent STT server, return transcript string."""
    if not _stt_ready.wait(timeout=20):
        raise RuntimeError('STT server startup timeout')
    result = threading.Event()
    out = [None]
    def cb(text):
        out[0] = text
        result.set()
    _pending.append(cb)
    _stt_proc.stdin.write(wav_path + '\n')
    _stt_proc.stdin.flush()
    if not result.wait(timeout=15):
        _pending.clear()
        raise RuntimeError('STT transcription timeout')
    try:
        os.remove(wav_path)
    except FileNotFoundError:
        pass
    return out[0] or ''

# Boot eagerly — model loads while user hasn't spoken yet
_start_stt()


def record_command(source, stop_recording):
    print(f'[listener] recording command (source: {source})...')
    subprocess.run(['osascript', '-e', 'beep'], capture_output=True)

    frames = []
    max_chunks = int(MAX_RECORD_SECONDS * SAMPLE_RATE / CHUNK_SIZE)

    with sd.InputStream(samplerate=SAMPLE_RATE, channels=1,
                        dtype='float32', blocksize=CHUNK_SIZE) as stream:
        for _ in range(max_chunks):
            if stop_recording.is_set():
                break
            chunk, _ = stream.read(CHUNK_SIZE)
            frames.append(chunk.copy())

    if not frames:
        return

    audio    = np.concatenate(frames, axis=0)
    tmp_path = os.path.join(AUDIO_DIR, f'command_{int(time.time())}.wav')
    wavfile.write(tmp_path, SAMPLE_RATE, (audio * 32767).astype(np.int16))

    print('[listener] transcribing...')
    try:
        transcript = transcribe(tmp_path)
    except Exception as e:
        print(f'[listener] stt error: {e}')
        try:
            os.remove(tmp_path)
        except FileNotFoundError:
            pass
        return

    if not transcript or transcript.startswith('ERROR:'):
        print('[listener] empty transcript — ignoring')
        return

    transcript = transcript.split('\n')[0].strip()
    print(f'[listener] transcript: "{transcript}"')

    command = {
        'transcript': transcript,
        'source':     source,
        'timestamp':  time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()),
    }
    tmp_cmd = COMMAND_PATH + '.tmp'
    with open(tmp_cmd, 'w') as f:
        json.dump(command, f)
    os.replace(tmp_cmd, COMMAND_PATH)
    print(f'[listener] ✅ command written: "{transcript}"')


is_recording = threading.Event()
stop_recording = None

right_option_pressed = False

def on_press(key):
    global right_option_pressed, stop_recording
    if key == keyboard.Key.alt_r and not right_option_pressed:
        right_option_pressed = True
        if not is_recording.is_set():
            stop_recording = threading.Event()
            is_recording.set()
            print('[listener] Right Option held — listening...')
            threading.Thread(
                target=lambda: (record_command('keyboard', stop_recording),
                               is_recording.clear()),
                daemon=True
            ).start()

def on_release(key):
    global right_option_pressed
    if key == keyboard.Key.alt_r:
        right_option_pressed = False
        if stop_recording is not None:
            stop_recording.set()


print('[listener] Junior voice listener ready')
print('[listener] Hold Right Option key to speak')

with keyboard.Listener(on_press=on_press, on_release=on_release) as listener:
    listener.join()
