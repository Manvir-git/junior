# Junior's personal Whisper — train on Manvir's voice, accent, vocab

Why: stock Whisper (even large-v3 on Groq) keeps mangling his Punjabi/Hinglish commands
("play Punjab Toh Sohna by Dulla" → "lai punjab sosona bhai bidla"). Vocabulary prompts help;
a model fine-tuned on HIS recordings is the real fix — same idea as Siri's per-user adaptation,
but ours runs on the Mac and keeps improving.

## The loop

1. **Collect** (phone): Voice screen → settings (waveform icon) → **Train Junior on your voice**.
   ~75 prompts generated from his real songs/commands. 10–15 min. Resumable.
   Every normal voice command ALSO uploads as a weak-labelled sample automatically
   (kill switch: UserDefaults `voiceSampleUpload`).
   Everything lands in `~/.junior/voice_training/` (wav + samples.jsonl).

2. **Prepare**: `python3 prepare_dataset.py` (add `--live` to include daily-usage samples
   after checking their transcripts aren't garbage — scripted-only for the first run).

3. **Train** (GPU strongly recommended — free Colab T4, ~1–2 h for whisper-small):
   - Colab: upload `~/.junior/voice_training/` (or just `dataset/` + wavs), then
     `pip install -U transformers datasets peft soundfile librosa accelerate`
     `python3 train.py --data ./voice_training/dataset`
   - Mac fallback: `python3 train.py --device mps` (slow — overnight).
   Output: `./junior-whisper` (merged checkpoint).

4. **Serve on the Mac** (keeps voice private + Groq-independent):
   ```bash
   pip install faster-whisper ctranslate2
   ct2-transformers-converter --model ./junior-whisper --output_dir ./junior-whisper-ct2 \
       --quantization int8
   ```
   Then a ~20-line FastAPI/Express wrapper exposing POST /transcribe on the Mac
   (faster-whisper, int8, ~500 MB RAM — fits the E4B-only budget; do NOT load a second LLM).
   Phone `Transcriber.swift` then gets a MAC-FIRST rung on the ladder:
   Mac-local (personal model, LAN) → Groq (stock large-v3) → on-device.

5. **Wake word bonus**: the scripted "Junior" clips are exactly the positives needed to retrain
   `JuniorWake.mlmodel` on his real voice (Create ML sound classifier — see wake_word_model
   memory for the recipe). One recording session feeds both models.

## Ground rules

- whisper-**small** first. On 15–30 min of one speaker's data it reliably beats stock large-v3
  *for that speaker's domain*, and it serves fast on the M-chip. Go medium only if small
  disappoints on the val set.
- Scripted samples carry the prompt as ground truth. Live samples carry whatever STT guessed —
  review before trusting (`--live`), or they teach the model its own mistakes.
- Target: ≥15 min audio. Below 10 min the tune still helps accent, but vocab wins shrink.
- Re-run the loop monthly: live samples accumulate on their own, so each retrain knows the
  newest songs/phrases for free.
