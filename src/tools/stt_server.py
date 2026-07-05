#!/usr/bin/env python3
"""Persistent STT server — loads model once, transcribes on demand via stdin/stdout."""
import sys
import os
import json

from faster_whisper import WhisperModel

# HOTWORD biasing (the Siri mechanism, done properly): faster-whisper injects these into the
# decoding prompt of every window, boosting HIS artists/songs/people so names come out spelled
# right instead of phonetic soup. This is personalization at the BIASING layer — the field-test
# lesson was that replacing the acoustic model with a small fine-tune made general speech WORSE.
def load_hotwords():
    names = []
    try:
        prof = json.load(open(os.path.expanduser("~/.junior/music_profile.json")))
        names += list(prof.get("artistAffinity", {}).keys())[:22]
        names += [str(s.get("title", "")).split("(")[0].strip()
                  for s in prof.get("topSongs", [])[:22]]
    except Exception:
        pass
    return ", ".join(dict.fromkeys(n for n in names if n)) or None

HOTWORDS = load_hotwords()
VOCAB_PROMPT = "Hinglish and Punjabi voice commands to assistant Junior: gaana chalao, band karo, yaad dilana, kinni, vaje."

# Model choice — ROUTING architecture (benchmarked 2026-07-03 on his val set):
#   The Mac's transcription role is COMMANDS (X raw audio + phone fallback when Groq is down);
#   free-form speech goes to Groq large-v3 from the phone. For commands the personal fine-tune
#   wins everything: 89.9% @ 1.1s/clip vs turbo 75.5% @ 5.1s (hotwords only lifted turbo to
#   78.3% @ 7.5s — still worse AND 7x slower). So: personal by default; JUNIOR_STT=turbo to A/B.
PERSONAL = os.path.expanduser("~/.junior/models/junior-whisper-ct2")
choice = os.environ.get("JUNIOR_STT", "personal")
IS_PERSONAL = choice == "personal" and os.path.isdir(PERSONAL)
if IS_PERSONAL:
    model = WhisperModel(PERSONAL, device="cpu", compute_type="int8")
    print("MODEL personal", file=sys.stderr, flush=True)
else:
    model = WhisperModel("large-v3-turbo", device="cpu", compute_type="int8")
    print("MODEL turbo+hotwords", file=sys.stderr, flush=True)

# Signal ready
print("READY", flush=True)

for line in sys.stdin:
    path = line.strip()
    if not path:
        continue
    try:
        # beam_size=1 (greedy) ~halves decode time vs the default beam of 5. vad_filter drops
        # non-speech BEFORE decoding — this both speeds things up AND stops Whisper's classic
        # silence-hallucinations ("thank you for watching", "I thank you for your support") that
        # were polluting the voice path. condition_on_previous_text=False avoids repetition loops.
        # Personal fine-tune: NO prompt/hotwords — its 89.9% bench was bare (names are baked in
        # by training; prompt injection on a LoRA-tuned model degraded output in field tests).
        # Turbo (A/B only): hotwords + domain prompt, the shallow-biasing recipe.
        kwargs = {} if IS_PERSONAL else {"initial_prompt": VOCAB_PROMPT, "hotwords": HOTWORDS}
        segments, _ = model.transcribe(
            path, language="en", beam_size=5,
            vad_filter=True, vad_parameters=dict(min_silence_duration_ms=400),
            condition_on_previous_text=False,
            **kwargs,
        )
        text = " ".join(s.text for s in segments).strip()
        print(text, flush=True)
    except Exception as e:
        print(f"ERROR: {e}", flush=True)
    finally:
        try:
            os.unlink(path)
        except:
            pass
