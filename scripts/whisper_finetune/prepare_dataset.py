#!/usr/bin/env python3
"""Turn ~/.junior/voice_training/ (collected by the phone) into train/val manifests.

Scripted samples use the PROMPT as ground truth (he read exactly that text).
Live samples use the STT transcript — noisier labels, so they're included only with --live.

Usage:
  python3 prepare_dataset.py            # scripted only (recommended for the first tune)
  python3 prepare_dataset.py --live     # + live command samples (weak labels)
"""
import json, os, sys, wave, random

DIR = os.path.expanduser("~/.junior/voice_training")
OUT = os.path.join(DIR, "dataset")

def wav_seconds(path):
    try:
        with wave.open(path) as w:
            return w.getnframes() / float(w.getframerate() or 16000)
    except Exception:
        return 0.0

def main():
    include_live = "--live" in sys.argv
    rows, total_sec = [], 0.0
    with open(os.path.join(DIR, "samples.jsonl")) as f:
        for line in f:
            try:
                e = json.loads(line)
            except Exception:
                continue
            # wake-session clips carry the prompt as ground truth too ("Junior", "hey Junior",
            # "gaana laga de Junior" read verbatim) — scripted-quality labels, and they teach
            # the wake word + command openings in BOTH mics' sound.
            text = (e.get("prompt") or "").strip() if e.get("kind") in ("scripted", "wake") \
                else (e.get("transcript") or "").strip()
            # FREESTYLE clips: the prompt is an instruction, not what he said. Label them at
            # training time (large-v3 + a human skim) before including — see README.
            if text.startswith("FREESTYLE"):
                continue
            if not text or (e.get("kind") not in ("scripted", "wake") and not include_live):
                continue
            path = os.path.join(DIR, e["file"])
            sec = wav_seconds(path)
            if sec < 0.6 or sec > 30:
                continue
            rows.append({"audio": path, "text": text, "kind": e.get("kind", "live")})
            total_sec += sec

    if not rows:
        sys.exit("No usable samples yet — record via the phone's Voice Training screen first.")

    random.Random(7).shuffle(rows)
    n_val = max(3, len(rows) // 10)
    os.makedirs(OUT, exist_ok=True)
    for name, chunk in (("val", rows[:n_val]), ("train", rows[n_val:])):
        with open(os.path.join(OUT, f"{name}.jsonl"), "w") as f:
            for r in chunk:
                f.write(json.dumps(r, ensure_ascii=False) + "\n")

    print(f"samples: {len(rows)}  ({total_sec/60:.1f} min of audio)")
    print(f"train: {len(rows)-n_val}   val: {n_val}")
    print(f"manifests → {OUT}/train.jsonl, val.jsonl")
    if total_sec < 10 * 60:
        print("NOTE: <10 min of audio — trainable, but 15–30 min gives a clearly better model.")

if __name__ == "__main__":
    main()
