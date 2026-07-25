#!/usr/bin/env python3
# speakerVerify.py — speaker VERIFICATION gate (Manvir's architecture, 2026-07-26).
#
# The wake word answers "did someone say junior?"; THIS answers "was it Manvir?" — content-independent,
# so it rejects ANY voice the Mac produces (shows, music, other people, Junior's own TTS) because none
# of their voice-EMBEDDINGS are near his. Proven separation: his voice cos≈0.71, all Mac audio <0.17.
#
# Runs ONLY on a wake hit (the ear POSTs the ~1s buffer), so the always-on cost is zero. ECAPA-TDNN
# (speechbrain, VoxCeleb) loaded once and kept warm. Enrolled embedding = mean of his Mac-mic samples.
#
# Endpoints (localhost only):
#   GET  /health            -> {ok, enrolled, samples, threshold}
#   POST /verify {path}     -> {accept, score}    (path = a wav file, the wake buffer)
#   POST /enroll            -> recompute the enrolled embedding from voice_training/mac_mic_wake/

import os, json, glob, warnings
warnings.filterwarnings("ignore")
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HOME = os.path.expanduser("~")
ENROLL_DIR = f"{HOME}/.junior/voice_training/mac_mic_wake"
ENROLL_FILE = f"{HOME}/.junior/speaker_enroll.npy"
PORT = 4529
# Threshold tuned on the measured gap (his 0.71 vs media 0.17). 0.40 = big margin both ways; lower =
# more lenient (fewer missed real wakes), higher = stricter (fewer media false-accepts).
THRESHOLD = float(os.environ.get("JUNIOR_SPK_THRESHOLD", "0.28"))

import numpy as np, librosa, torch
from speechbrain.inference.speaker import EncoderClassifier

print("[speaker] loading ECAPA-TDNN...", flush=True)
_enc = EncoderClassifier.from_hparams(source="speechbrain/spkrec-ecapa-voxceleb",
                                      savedir="/tmp/ecapa", run_opts={"device": "cpu"})
print("[speaker] model ready", flush=True)

def embed(path, maxs=4.0):
    y, _ = librosa.load(path, sr=16000, mono=True)
    # trim leading/trailing silence, then RMS-normalize (level must not influence the voice embedding —
    # his raw voice varies in loudness; media does too). Skip if there's essentially no signal.
    y, _ = librosa.effects.trim(y, top_db=30) if len(y) > 1600 else (y, None)
    y = y[: int(16000 * maxs)]
    if len(y) < 8000:
        return None
    rms = float(np.sqrt(np.mean(y ** 2)))
    if rms < 1e-4:              # essentially silence → no voice to verify
        return None
    y = (y * (0.06 / rms)).clip(-1, 1)
    with torch.no_grad():
        e = _enc.encode_batch(torch.tensor(y).unsqueeze(0)).squeeze().numpy()
    n = np.linalg.norm(e)
    return e / n if n > 1e-9 else None

# We keep EVERY enrollment embedding (a gallery) and verify by MAX cosine to any of them — far more
# robust to his voice varying across sessions/distance than cosine-to-the-mean (which a single-session
# 10-sample enrollment overfits). Enrollment sources: his Mac-mic wake samples + his accumulated PTT
# commands (mac_mic/) — every real command broadens the gallery across sessions automatically.
_gallery = None   # np.array [N, D]
def load_enroll():
    global _gallery
    if os.path.exists(ENROLL_FILE):
        _gallery = np.load(ENROLL_FILE)
        print(f"[speaker] loaded gallery {_gallery.shape} from {ENROLL_FILE}", flush=True)
        # self-consistency: how tightly do the enrollment samples agree? (sanity)
        if len(_gallery) > 1:
            sims = _gallery @ _gallery.T; np.fill_diagonal(sims, np.nan)
            print(f"[speaker] gallery self-cosine mean {np.nanmean(sims):.2f} min {np.nanmin(sims):.2f}", flush=True)
        return
    do_enroll()

def do_enroll():
    global _gallery
    srcs = sorted(glob.glob(f"{ENROLL_DIR}/*.wav")) + sorted(glob.glob(f"{os.path.dirname(ENROLL_DIR)}/mac_mic/*.wav"))
    embs = [e for p in srcs if (e := embed(p)) is not None]
    if not embs:
        print("[speaker] NO enrollment samples — run enrollment (touch ~/.junior/ear_enroll.txt while listening)", flush=True)
        _gallery = None; return 0
    _gallery = np.array(embs)
    np.save(ENROLL_FILE, _gallery)
    if len(embs) > 1:
        sims = _gallery @ _gallery.T; np.fill_diagonal(sims, np.nan)
        print(f"[speaker] enrolled gallery {_gallery.shape}; self-cosine mean {np.nanmean(sims):.2f}", flush=True)
    return len(embs)

def verify(path):
    if _gallery is None:
        return {"accept": True, "score": 1.0, "note": "not enrolled — fail open"}
    e = embed(path)
    if e is None:
        return {"accept": False, "score": 0.0, "note": "no voice in buffer"}
    sims = _gallery @ e                      # cosine to each enrollment sample
    score = float(np.max(sims))              # best match wins
    return {"accept": score >= THRESHOLD, "score": round(score, 3),
            "mean": round(float(np.mean(sims)), 3), "threshold": THRESHOLD}

class H(BaseHTTPRequestHandler):
    def _send(self, obj, code=200):
        b = json.dumps(obj).encode()
        self.send_response(code); self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(b))); self.end_headers(); self.wfile.write(b)
    def log_message(self, *a): pass
    def do_GET(self):
        if self.path == "/health":
            self._send({"ok": True, "enrolled": _gallery is not None,
                        "gallery": (0 if _gallery is None else len(_gallery)),
                        "samples": len(glob.glob(f"{ENROLL_DIR}/*.wav")), "threshold": THRESHOLD})
        else: self._send({"error": "not found"}, 404)
    def do_POST(self):
        n = int(self.headers.get("Content-Length", 0))
        try: body = json.loads(self.rfile.read(n) or b"{}")
        except Exception: body = {}
        if self.path == "/verify":
            p = body.get("path", "")
            if not p or not os.path.exists(p): self._send({"accept": True, "score": 1.0, "note": "no path — fail open"})
            else: self._send(verify(p))
        elif self.path == "/enroll":
            self._send({"ok": True, "samples": do_enroll()})
        else: self._send({"error": "not found"}, 404)

if __name__ == "__main__":
    load_enroll()
    print(f"[speaker] verify service on 127.0.0.1:{PORT} (threshold {THRESHOLD})", flush=True)
    ThreadingHTTPServer(("127.0.0.1", PORT), H).serve_forever()
