#!/usr/bin/env python3
"""Persistent Kokoro TTS server — loads the ~300MB ONNX model ONCE, then synthesizes on demand.

The old path spawned a fresh python that ran Kokoro(model, voices) on every single utterance,
paying the full model-load cost (~1-3s) before any audio. This keeps the model warm so synthesis
is just the generate call. Protocol (stdin → stdout, one line each):
    request:  <out_wav_path>\t<text>
    response: DONE\t<out_wav_path>   |   ERR\t<message>
"""
import sys
import os

KOKORO_DIR = os.path.expanduser('~/.junior/kokoro')
MODEL  = os.path.join(KOKORO_DIR, 'kokoro-v1.0.onnx')
VOICES = os.path.join(KOKORO_DIR, 'voices-v1.0.bin')
VOICE  = os.environ.get('JUNIOR_TTS_VOICE', 'am_echo')
SPEED  = float(os.environ.get('JUNIOR_TTS_SPEED', '1.0'))

from kokoro_onnx import Kokoro
import soundfile as sf

kokoro = Kokoro(MODEL, VOICES)

print("READY", flush=True)

for line in sys.stdin:
    line = line.rstrip('\n')
    if not line:
        continue
    try:
        out_path, _, text = line.partition('\t')
        text = text.strip()
        if not text:
            print(f"ERR\tempty text", flush=True)
            continue
        samples, sr = kokoro.create(text, voice=VOICE, speed=SPEED)
        sf.write(out_path, samples, sr)
        print(f"DONE\t{out_path}", flush=True)
    except Exception as e:
        print(f"ERR\t{e}", flush=True)
