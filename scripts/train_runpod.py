"""
Junior 14B Fine-tune — RunPod + Unsloth
========================================
GPU: A10G (24GB) minimum, A100 40GB recommended
Cost: ~$1-3 total on A10G spot, ~$2-5 on A100

Setup on RunPod pod (run once):
  pip install "unsloth[colab-new] @ git+https://github.com/unslothai/unsloth.git"
  pip install trl datasets

Upload dataset:
  scp scripts/dataset/train.jsonl root@<pod>:/workspace/
  scp scripts/dataset/valid.jsonl root@<pod>:/workspace/
  scp scripts/train_runpod.py root@<pod>:/workspace/

Run:
  python3 train_runpod.py

Download result:
  scp root@<pod>:/workspace/junior-14b/gguf/junior-14b-q4_k_m.gguf ./scripts/models/
"""

import os, torch
from unsloth import FastLanguageModel
from unsloth.chat_templates import get_chat_template
from datasets import load_dataset
from trl import SFTTrainer, TrainingArguments, DataCollatorForSeq2Seq

# ── Config ────────────────────────────────────────────────────────────────────
MODEL_NAME      = "unsloth/Qwen2.5-14B-Instruct-bnb-4bit"
MAX_SEQ_LENGTH  = 4096
OUTPUT_DIR      = "junior-14b"
TRAIN_FILE      = "train.jsonl"
VALID_FILE      = "valid.jsonl"
LORA_RANK       = 32       # 16 = faster/smaller, 64 = more capacity
EPOCHS          = 3
BATCH_SIZE      = 2        # per device; increase to 4 on A100 80GB
GRAD_ACCUM      = 4        # effective batch = BATCH_SIZE * GRAD_ACCUM = 8
LR              = 1e-4

# ── Load model ────────────────────────────────────────────────────────────────
print("Loading model...")
model, tokenizer = FastLanguageModel.from_pretrained(
    model_name     = MODEL_NAME,
    max_seq_length = MAX_SEQ_LENGTH,
    dtype          = None,
    load_in_4bit   = True,
)

# ── Apply LoRA ────────────────────────────────────────────────────────────────
model = FastLanguageModel.get_peft_model(
    model,
    r                        = LORA_RANK,
    target_modules           = ["q_proj", "k_proj", "v_proj", "o_proj",
                                 "gate_proj", "up_proj", "down_proj"],
    lora_alpha               = LORA_RANK * 2,
    lora_dropout             = 0,
    bias                     = "none",
    use_gradient_checkpointing= "unsloth",
    random_state             = 42,
)

# ── Apply Qwen 2.5 chat template ──────────────────────────────────────────────
tokenizer = get_chat_template(tokenizer, chat_template="qwen-2.5")

def format_batch(examples):
    texts = [
        tokenizer.apply_chat_template(conv, tokenize=False, add_generation_prompt=False)
        for conv in examples["messages"]
    ]
    return {"text": texts}

# ── Load dataset ──────────────────────────────────────────────────────────────
print("Loading dataset...")
dataset = load_dataset("json", data_files={
    "train":      TRAIN_FILE,
    "validation": VALID_FILE,
})
dataset = dataset.map(format_batch, batched=True)
print(f"  train: {len(dataset['train'])} | valid: {len(dataset['validation'])}")

# ── Trainer ───────────────────────────────────────────────────────────────────
trainer = SFTTrainer(
    model         = model,
    tokenizer     = tokenizer,
    train_dataset = dataset["train"],
    eval_dataset  = dataset["validation"],
    dataset_text_field = "text",
    max_seq_length     = MAX_SEQ_LENGTH,
    data_collator      = DataCollatorForSeq2Seq(tokenizer=tokenizer),
    dataset_num_proc   = 2,
    packing            = False,
    args = TrainingArguments(
        per_device_train_batch_size = BATCH_SIZE,
        gradient_accumulation_steps = GRAD_ACCUM,
        warmup_ratio                = 0.05,
        num_train_epochs            = EPOCHS,
        learning_rate               = LR,
        fp16                        = not torch.cuda.is_bf16_supported(),
        bf16                        = torch.cuda.is_bf16_supported(),
        logging_steps               = 20,
        eval_strategy               = "steps",
        eval_steps                  = 100,
        save_strategy               = "steps",
        save_steps                  = 200,
        save_total_limit            = 2,
        load_best_model_at_end      = True,
        metric_for_best_model       = "eval_loss",
        output_dir                  = OUTPUT_DIR,
        optim                       = "adamw_8bit",
        weight_decay                = 0.01,
        lr_scheduler_type           = "cosine",
        seed                        = 42,
        report_to                   = "none",
    ),
)

# ── Train ─────────────────────────────────────────────────────────────────────
print("\nStarting training...")
trainer_stats = trainer.train()
print(f"\nTraining done — {trainer_stats.metrics['train_runtime']:.0f}s")

# ── Save LoRA adapters ────────────────────────────────────────────────────────
adapter_path = f"{OUTPUT_DIR}/adapters"
model.save_pretrained(adapter_path)
tokenizer.save_pretrained(adapter_path)
print(f"Adapters saved → {adapter_path}")

# ── Save GGUF for Ollama (Q4_K_M) ────────────────────────────────────────────
gguf_path = f"{OUTPUT_DIR}/gguf"
print(f"\nConverting to GGUF Q4_K_M → {gguf_path}")
model.save_pretrained_gguf(gguf_path, tokenizer, quantization_method="q4_k_m")

print(f"""
═══════════════════════════════════════════
Done! Files in {gguf_path}/
  junior-14b-unsloth.Q4_K_M.gguf

Next steps:
  1. scp root@<pod>:{gguf_path}/*.gguf ./scripts/models/junior-14b.gguf
  2. ollama create junior-14b -f scripts/Modelfile
  3. ollama run junior-14b
═══════════════════════════════════════════
""")
