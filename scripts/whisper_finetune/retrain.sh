#!/bin/bash
# One-command retrain: dataset → LoRA fine-tune → CT2 convert → install → reload STT server.
# Run whenever new recordings have accumulated (Punjabi session, live samples, noisy pass).
set -e
cd "$(dirname "$0")"

echo "── preparing dataset"
.venv/bin/python prepare_dataset.py "$@"

echo "── training (MPS, ~5-10 min)"
.venv/bin/python train.py --device mps

echo "── converting to CT2 int8"
.venv/bin/ct2-transformers-converter --model ./junior-whisper \
    --output_dir ~/.junior/models/junior-whisper-ct2 --quantization int8 --force

echo "── reloading STT server"
pm2 restart junior-api

echo "── done — check: grep 'MODEL personal' ~/.pm2/logs/junior-api-error.log | tail -1"
