#!/bin/bash
# Junior Fine-tune — Mac MLX (local, free)
# ==========================================
# Targets: 14B (production), 7B, 3B
# Requirements: Apple Silicon Mac, 16GB+ RAM (36GB for 14B)
#
# Usage:
#   bash scripts/finetune.sh          # fine-tune 14B (default)
#   bash scripts/finetune.sh 7b       # fine-tune 7B (faster, good quality)
#   bash scripts/finetune.sh 3b       # fine-tune 3B (very fast, Pi/edge)
#   bash scripts/finetune.sh all      # all three
#
# After completion:
#   ollama create junior-14b -f scripts/Modelfile
#   # then update router.js: 'qwen2.5:14b' → 'junior-14b'

set -e

TARGET=${1:-14b}
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
DATASET_DIR="$SCRIPT_DIR/dataset"
MODELS_DIR="$SCRIPT_DIR/models"

mkdir -p "$MODELS_DIR"

# ── Deps ──────────────────────────────────────────────────────────────────────
if ! python3 -c "import mlx_lm" &>/dev/null 2>&1; then
  echo "Installing mlx-lm..."
  pip install mlx-lm
fi

if ! command -v ollama &>/dev/null; then
  echo "Warning: ollama not found — skipping Ollama import"
  SKIP_OLLAMA=1
fi

# ── Dataset ───────────────────────────────────────────────────────────────────
if [ ! -f "$DATASET_DIR/train.jsonl" ]; then
  echo "Generating dataset..."
  node "$SCRIPT_DIR/generate_dataset.js"
fi

TRAIN_COUNT=$(wc -l < "$DATASET_DIR/train.jsonl")
VALID_COUNT=$(wc -l < "$DATASET_DIR/valid.jsonl")
echo "Dataset: $TRAIN_COUNT train | $VALID_COUNT valid"

# ── Fine-tune function ────────────────────────────────────────────────────────
finetune() {
  local MODEL_HF=$1    # HuggingFace model ID
  local OUT_NAME=$2    # output name
  local ITERS=$3       # training iterations
  local BATCH=$4       # batch size
  local LAYERS=$5      # LoRA layers

  echo ""
  echo "═══════════════════════════════════════════════════"
  echo "  Model  : $MODEL_HF"
  echo "  Output : $OUT_NAME"
  echo "  Iters  : $ITERS | Batch: $BATCH | LoRA layers: $LAYERS"
  echo "═══════════════════════════════════════════════════"

  local ADAPTER_DIR="$MODELS_DIR/${OUT_NAME}-adapters"

  # Train with QLoRA
  python3 -m mlx_lm lora \
    --model "$MODEL_HF" \
    --train \
    --data "$DATASET_DIR" \
    --iters "$ITERS" \
    --batch-size "$BATCH" \
    --num-layers "$LAYERS" \
    --learning-rate 1e-4 \
    --adapter-path "$ADAPTER_DIR" \
    --val-batches 10 \
    --steps-per-report 50 \
    --steps-per-eval 100 \
    --save-every 200

  echo ""
  echo "Adapters saved → $ADAPTER_DIR"

  # Fuse adapters into full model
  local FUSED_DIR="$MODELS_DIR/${OUT_NAME}-fused"
  echo "Fusing adapters..."
  python3 -m mlx_lm fuse \
    --model "$MODEL_HF" \
    --adapter-path "$ADAPTER_DIR" \
    --save-path "$FUSED_DIR"

  # Convert fused model → GGUF Q4_K_M for Ollama
  local GGUF="$MODELS_DIR/${OUT_NAME}.gguf"
  echo "Converting to GGUF..."

  # Try mlx built-in first
  if python3 -m mlx_lm convert --help 2>&1 | grep -q "\-\-gguf"; then
    python3 -m mlx_lm convert \
      --hf-path "$FUSED_DIR" \
      --mlx-path "$FUSED_DIR" \
      --quantize --q-bits 4 \
      --gguf "$GGUF" 2>/dev/null && echo "GGUF done: $GGUF"
  fi

  # Fallback: llama.cpp
  if [ ! -f "$GGUF" ]; then
    if [ -f "$HOME/llama.cpp/convert_hf_to_gguf.py" ]; then
      python3 "$HOME/llama.cpp/convert_hf_to_gguf.py" \
        "$FUSED_DIR" --outtype q4_k_m --outfile "$GGUF"
    else
      echo ""
      echo "GGUF converter not found. To install:"
      echo "  brew install llama.cpp"
      echo "  # or: git clone https://github.com/ggerganov/llama.cpp ~/llama.cpp && cd ~/llama.cpp && make"
      echo ""
      echo "Manual convert:"
      echo "  llama-quantize $FUSED_DIR/model.gguf $GGUF Q4_K_M"
      GGUF="$FUSED_DIR"
    fi
  fi

  # Import into Ollama
  if [ -z "$SKIP_OLLAMA" ]; then
    # Update Modelfile FROM path
    sed "s|FROM .*|FROM $GGUF|" "$SCRIPT_DIR/Modelfile" > "$MODELS_DIR/${OUT_NAME}.Modelfile"
    echo "Creating Ollama model $OUT_NAME..."
    ollama create "$OUT_NAME" -f "$MODELS_DIR/${OUT_NAME}.Modelfile"
    echo ""
    echo "  ✓ Run: ollama run $OUT_NAME"
  fi

  echo "Done: $OUT_NAME"
}

# ── Run ───────────────────────────────────────────────────────────────────────
#         HuggingFace model ID                             name        iters  batch  lora_layers
# 14B: ~8-12h on M2 Pro, ~4-5h on M3 Max (36GB RAM needed) — leave overnight
# 7B:  ~3-4h on M2 Pro (16GB RAM needed)
# 3B:  ~1.5h on M2 Pro (8GB RAM needed)

case "$TARGET" in
  14b|default)
    # 2845 train / batch 2 = 1423 steps/epoch × 3 epochs = 4269
    finetune "mlx-community/Qwen2.5-14B-Instruct-4bit"  "junior-14b"  4269   2   16
    ;;
  7b)
    # 2845 train / batch 4 = 712 steps/epoch × 3 epochs = 2136
    finetune "mlx-community/Qwen2.5-7B-Instruct-4bit"   "junior-7b"   2136   4   16
    ;;
  3b)
    # 2845 train / batch 4 = 712 steps/epoch × 3 epochs = 2136
    finetune "mlx-community/Qwen2.5-3B-Instruct-4bit"   "junior-3b"   2136   4   16
    ;;
  all)
    finetune "mlx-community/Qwen2.5-14B-Instruct-4bit"  "junior-14b"  4269   2   16
    finetune "mlx-community/Qwen2.5-7B-Instruct-4bit"   "junior-7b"   2136   4   16
    finetune "mlx-community/Qwen2.5-3B-Instruct-4bit"   "junior-3b"   2136   4   16
    ;;
  *)
    echo "Usage: $0 [14b|7b|3b|all]"; exit 1
    ;;
esac

echo ""
echo "═══════════════════════════════════════════════════"
echo "Fine-tuning complete!"
echo ""
echo "Next: update src/agent/router.js"
echo "  normal:  'qwen2.5:14b'  →  'junior-14b'"
echo "  complex: 'qwen2.5:14b'  →  'junior-14b'"
echo ""
echo "Test it:"
echo "  ollama run junior-14b"
echo "═══════════════════════════════════════════════════"
