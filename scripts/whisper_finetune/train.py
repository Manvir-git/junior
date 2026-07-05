#!/usr/bin/env python3
"""LoRA fine-tune of Whisper on Manvir's voice (accent + vocab).

Run on a GPU (free Colab T4 is fine — upload ~/.junior/voice_training/ first) or, slowly,
on the Mac with --device mps. whisper-small is the sweet spot: fine-tuned on HIS voice it
beats stock large-v3 on his commands, and it's small enough to serve locally.

  pip install -U transformers datasets peft soundfile librosa accelerate
  python3 train.py --data ~/.junior/voice_training/dataset --model openai/whisper-small

Outputs ./junior-whisper (merged, ready for faster-whisper conversion — see README).
"""
import argparse, json, os

import torch
from datasets import Dataset, Audio
from transformers import (WhisperProcessor, WhisperForConditionalGeneration,
                          Seq2SeqTrainer, Seq2SeqTrainingArguments)
from peft import LoraConfig, get_peft_model

def load_manifest(path):
    rows = [json.loads(l) for l in open(path)]
    ds = Dataset.from_list(rows)
    return ds.cast_column("audio", Audio(sampling_rate=16000))

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", default=os.path.expanduser("~/.junior/voice_training/dataset"))
    ap.add_argument("--model", default="openai/whisper-small")
    ap.add_argument("--device", default="cuda" if torch.cuda.is_available()
                    else "mps" if torch.backends.mps.is_available() else "cpu")
    ap.add_argument("--epochs", type=int, default=6)
    ap.add_argument("--resume", action="store_true",
                    help="continue from the last checkpoint in ./junior-whisper-lora")
    args = ap.parse_args()

    processor = WhisperProcessor.from_pretrained(args.model, language="en", task="transcribe")
    # torch_dtype float32: large-v3-turbo ships fp16 weights, which crash MPS training with
    # "Input type (float) and bias type (c10::Half)" — small/medium ship fp32 and never hit this.
    model = WhisperForConditionalGeneration.from_pretrained(args.model, torch_dtype=torch.float32)
    model.config.forced_decoder_ids = None
    model = get_peft_model(model, LoraConfig(
        r=16, lora_alpha=32, lora_dropout=0.05,
        target_modules=["q_proj", "v_proj"],
    ))
    model.print_trainable_parameters()

    def prep(batch):
        audio = batch["audio"]
        batch["input_features"] = processor(
            audio["array"], sampling_rate=16000, return_tensors="pt"
        ).input_features[0]
        batch["labels"] = processor.tokenizer(batch["text"]).input_ids
        return batch

    train = load_manifest(os.path.join(args.data, "train.jsonl")).map(prep, remove_columns=["audio", "text", "kind"])
    val   = load_manifest(os.path.join(args.data, "val.jsonl")).map(prep, remove_columns=["audio", "text", "kind"])

    class Collator:
        def __call__(self, features):
            input_features = [{"input_features": f["input_features"]} for f in features]
            batch = processor.feature_extractor.pad(input_features, return_tensors="pt")
            label_features = [{"input_ids": f["labels"]} for f in features]
            labels_batch = processor.tokenizer.pad(label_features, return_tensors="pt")
            labels = labels_batch["input_ids"].masked_fill(labels_batch.attention_mask.ne(1), -100)
            if (labels[:, 0] == processor.tokenizer.bos_token_id).all().cpu().item():
                labels = labels[:, 1:]
            batch["labels"] = labels
            return batch

    trainer = Seq2SeqTrainer(
        model=model,
        args=Seq2SeqTrainingArguments(
            output_dir="./junior-whisper-lora",
            per_device_train_batch_size=8 if args.device == "cuda" else 2,
            gradient_accumulation_steps=2,
            learning_rate=1e-4,
            num_train_epochs=args.epochs,
            fp16=args.device == "cuda",
            eval_strategy="epoch",
            save_strategy="epoch",
            logging_steps=10,
            remove_unused_columns=False,
            label_names=["labels"],
        ),
        train_dataset=train,
        eval_dataset=val,
        data_collator=Collator(),
    )
    trainer.train(resume_from_checkpoint=True if args.resume else None)

    # Merge LoRA into the base weights → a plain Whisper checkpoint any runtime can serve.
    merged = model.merge_and_unload()
    merged.save_pretrained("./junior-whisper")
    processor.save_pretrained("./junior-whisper")
    print("merged model → ./junior-whisper  (see README for faster-whisper conversion + serving)")

if __name__ == "__main__":
    main()
