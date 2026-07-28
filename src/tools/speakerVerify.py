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

def _encode(y):
    # RMS-normalize (level must not influence the voice embedding) + encode + L2-normalize.
    if len(y) < 8000:
        y = np.pad(y, (0, 8000 - len(y)))
    rms = float(np.sqrt(np.mean(y ** 2)))
    if rms < 1e-4:              # essentially silence → no voice
        return None
    y = (y * (0.06 / rms)).clip(-1, 1)
    with torch.no_grad():
        e = _enc.encode_batch(torch.tensor(y).unsqueeze(0)).squeeze().numpy()
    n = np.linalg.norm(e)
    return e / n if n > 1e-9 else None

def _load_trim(path, maxs=4.0):
    y, _ = librosa.load(path, sr=16000, mono=True)
    # trim leading/trailing silence (level is already handled by RMS-normalize in _encode).
    y, _ = librosa.effects.trim(y, top_db=30) if len(y) > 1600 else (y, None)
    return y[: int(16000 * maxs)]

def embed(path, maxs=4.0):        # whole-buffer embedding (used for enrollment)
    y = _load_trim(path, maxs)
    if len(y) < 8000:
        return None
    return _encode(y)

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
    _restat_and_calibrate()
    return len(embs)

# ADAPTIVE gallery (Manvir 2026-07-26): grow from his real high-confidence commands over time — but
# CAPPED so it never grows unbounded. The original enrollment stays as a stable base; adaptive rolls.
ADAPT_FILE = f"{HOME}/.junior/speaker_adaptive.npy"
MAX_ADAPT = 20          # HARD CAP — keep only the newest N auto-added samples
ADD_MIN = 0.45          # only enroll a command that ALREADY matches him well (never pollute on a weak one)
_adaptive = None        # np.array [M, D] or None

def full_gallery():
    if _adaptive is not None and len(_adaptive):
        return _adaptive if _gallery is None else np.vstack([_gallery, _adaptive])
    return _gallery

def load_adaptive():
    global _adaptive
    if os.path.exists(ADAPT_FILE):
        _adaptive = np.load(ADAPT_FILE)
        print(f"[speaker] loaded adaptive {_adaptive.shape} (cap {MAX_ADAPT})", flush=True)

def add_sample(path):
    global _adaptive
    e = embed(path)
    if e is None:
        return {"ok": False, "note": "no voice"}
    sc = score_test(e)                      # normalized (or raw MAX if no cohort)
    bar = THETA_UPDATE if _cohort is not None else ADD_MIN
    if sc < bar:                            # not clearly him → don't drift the gallery (anti-poison)
        return {"ok": False, "score": round(sc, 3), "note": "below update threshold"}
    _adaptive = e[None, :] if _adaptive is None else np.vstack([_adaptive, e[None, :]])
    if len(_adaptive) > MAX_ADAPT:
        _adaptive = _adaptive[-MAX_ADAPT:]  # CAP: keep the newest N only
    np.save(ADAPT_FILE, _adaptive)
    _restat_and_calibrate()
    return {"ok": True, "adaptive": len(_adaptive), "score": round(sc, 3)}

# LIVE RE-ENROLLMENT (2026-07-27): the old gallery was built from brief, quiet single words buried in a
# 4s silence window (self-cosine 0.42) — acoustically off from real wakes (louder, richer 1.5s
# utterances), so the owner scored ~0.05 and was locked out. These rebuild the base gallery from the
# EXACT live-wake capture path instead, so enrollment and verification finally share a distribution.
def reenroll_reset():
    global _gallery, _adaptive
    for f in (ENROLL_FILE, ADAPT_FILE):          # keep the broken enrollment as a backup, don't delete
        if os.path.exists(f):
            try: os.replace(f, f + ".bak")
            except Exception: pass
    _gallery = None; _adaptive = None
    _recompute_stats()
    print("[speaker] re-enroll: gallery cleared (old kept as .bak)", flush=True)
    return {"ok": True}

def reenroll_add(path):
    global _gallery
    e = embed(path)
    if e is None:
        return {"ok": False, "note": "no voice"}
    _gallery = e[None, :] if _gallery is None else np.vstack([_gallery, e[None, :]])
    np.save(ENROLL_FILE, _gallery)
    selfcos = None
    if len(_gallery) > 1:
        s = _gallery @ _gallery.T; np.fill_diagonal(s, np.nan)
        selfcos = round(float(np.nanmean(s)), 3)
    cal = _restat_and_calibrate()
    print(f"[speaker] re-enroll: gallery now {_gallery.shape}, self-cosine {selfcos}", flush=True)
    return {"ok": True, "gallery": len(_gallery), "self_cosine": selfcos, "calibrated": cal}

# ── AS-NORM (adaptive score normalization) + data-calibrated threshold ────────────────────────────
# Raw cosines drift room-to-room (near/far/noisy), so a fixed threshold can't hold — the exact reason
# the owner got locked out in a new room. AS-norm converts each cosine into a z-score against a fixed
# impostor COHORT (macOS TTS voices, text-aligned to "hey junior"), so ONE threshold transfers across
# conditions. The threshold itself is CALIBRATED from the cohort (impostor FAR target), not eyeballed.
# Falls back to raw-cosine MAX + THRESHOLD if the cohort file is absent (never regress to "locked out").
COHORT_FILE = f"{HOME}/.junior/cohort_ecapa.npy"
THETA_FILE  = f"{HOME}/.junior/speaker_theta.json"
_cohort = None            # [M,192] L2-normalized impostor rows
K = 200                   # top-K cohort scores per side
_gallery_stats  = None    # list[(mu,sig)] parallel to _gallery
_adaptive_stats = None    # list[(mu,sig)] parallel to _adaptive
THETA_ACCEPT = 0.8        # AS-norm accept threshold (calibrated from data; safe pre-calibration default)
THETA_UPDATE = 2.0        # bar for growing the gallery (well above accept — hysteresis)

def load_cohort():
    global _cohort, K
    if os.path.exists(COHORT_FILE):
        _cohort = np.load(COHORT_FILE)
        K = min(200, max(20, len(_cohort)))
        print(f"[speaker] AS-norm cohort {_cohort.shape}, K={K}", flush=True)

def _topk_mu_sig(scores, k):
    top = np.sort(scores)[-k:]
    return float(top.mean()), float(max(top.std(), 1e-6))

def _side_stats(vec):                       # (mu,sig) of vec vs the cohort
    return _topk_mu_sig(_cohort @ vec, K)

def _recompute_stats():
    global _gallery_stats, _adaptive_stats
    if _cohort is None:
        _gallery_stats = _adaptive_stats = None; return
    _gallery_stats  = [_side_stats(g) for g in _gallery]  if _gallery  is not None else None
    _adaptive_stats = [_side_stats(a) for a in _adaptive] if _adaptive is not None else None

def _gallery_with_stats():
    out = []
    if _gallery is not None and _gallery_stats is not None:
        out += list(zip(_gallery, _gallery_stats))
    if _adaptive is not None and _adaptive_stats is not None:
        out += list(zip(_adaptive, _adaptive_stats))
    return out

def as_norm(g, mu_e, sig_e, t, mu_t, sig_t):
    raw = float(g @ t)
    return 0.5 * ((raw - mu_e) / sig_e + (raw - mu_t) / sig_t)

def score_test(t):                          # t: one window embedding [192] → normalized score
    G = full_gallery()
    if G is None:
        return -9.9
    if _cohort is None:                      # graceful fallback: raw cosine MAX
        return float(np.max(G @ t))
    gs = _gallery_with_stats()
    if not gs:
        _recompute_stats(); gs = _gallery_with_stats()
        if not gs:
            return float(np.max(G @ t))
    mu_t, sig_t = _side_stats(t)
    ss = sorted((as_norm(g, mu, sig, t, mu_t, sig_t) for (g, (mu, sig)) in gs), reverse=True)
    return sum(ss[:2]) / len(ss[:2])         # top-2 mean pool — robust to one off gallery clip

def load_theta():
    global THETA_ACCEPT, THETA_UPDATE
    if os.path.exists(THETA_FILE):
        try:
            d = json.load(open(THETA_FILE))
            THETA_ACCEPT = float(d.get("theta_accept", THETA_ACCEPT))
            THETA_UPDATE = float(d.get("theta_update", THETA_UPDATE))
            print(f"[speaker] loaded theta_accept={THETA_ACCEPT:.3f} theta_update={THETA_UPDATE:.3f}", flush=True)
        except Exception:
            pass

def calibrate(far_accept=0.03, far_update=0.003):
    """Set the operating point from the impostor (cohort) side — hundreds of trials, unlike the noisy
    5-6-clip genuine side. theta_accept = the AS-norm score only ~3% of impostors exceed."""
    global THETA_ACCEPT, THETA_UPDATE
    gs = _gallery_with_stats()
    if _cohort is None or not gs:
        return None
    imp = []
    for j in range(len(_cohort)):
        t = _cohort[j]; mu_t, sig_t = _side_stats(t)
        imp.append(max(as_norm(g, mu, sig, t, mu_t, sig_t) for (g, (mu, sig)) in gs))
    imp = np.sort(np.array(imp))[::-1]
    pick = lambda far: float(imp[min(int(far * len(imp)), len(imp) - 1)])
    ta = pick(far_accept)
    # GENUINE-SIDE CLAMP (the lesson of the 1.44 lockout): the impostor tail alone can land the bar
    # ABOVE the owner's own scores when enrollment clips are short/noisy. Leave-one-out: each enroll
    # clip scored against the rest = a genuine-score sample. The accept bar must sit clearly below
    # it — this is a CONVENIENCE gate; a missed real wake is worse than a rare impostor slip.
    gs = _gallery_with_stats()
    if len(gs) >= 3:
        loo = []
        for i, (g, _) in enumerate(gs):
            rest = gs[:i] + gs[i + 1:]
            mu_t, sig_t = _side_stats(g)
            ss = sorted((as_norm(gg, mu, sig, g, mu_t, sig_t) for (gg, (mu, sig)) in rest), reverse=True)
            loo.append(sum(ss[:2]) / len(ss[:2]))
        loo_floor = float(np.percentile(loo, 25)) * 0.6   # well below typical genuine
        if ta > loo_floor:
            print(f"[speaker] clamp: impostor bar {ta:.3f} above genuine floor {loo_floor:.3f} — clamping", flush=True)
            ta = loo_floor
    tu = max(pick(far_update), ta + 0.5)     # update bar strictly above accept
    THETA_ACCEPT, THETA_UPDATE = ta, tu
    try:
        json.dump({"theta_accept": ta, "theta_update": tu}, open(THETA_FILE, "w"))
    except Exception:
        pass
    print(f"[speaker] calibrated theta_accept={ta:.3f} theta_update={tu:.3f} (cohort {len(imp)})", flush=True)
    return {"theta_accept": round(ta, 3), "theta_update": round(tu, 3)}

def _restat_and_calibrate():                 # call after ANY gallery change
    _recompute_stats(); return calibrate()

def verify(path):
    G = full_gallery()
    if G is None:
        return {"accept": True, "score": 1.0, "note": "not enrolled — fail open"}
    y = _load_trim(path)
    if len(y) < 8000:
        return {"accept": False, "score": 0.0, "note": "no voice in buffer"}
    # BEST-WINDOW scoring over the wake-word segment: whole buffer + short windows, take the best
    # normalized score. (Windows now ~0.9s, matching the text-dependent wake phrase — no silence pooling.)
    segs = [y]
    w, h = int(0.9 * 16000), int(0.4 * 16000)
    for s in range(0, max(1, len(y) - w + 1), h):
        segs.append(y[s:s + w])
    best = -9.9
    for seg in segs:
        e = _encode(seg)
        if e is None:
            continue
        sc = score_test(e)
        if sc > best:
            best = sc
    normed = _cohort is not None and _gallery_stats is not None
    thr = THETA_ACCEPT if normed else THRESHOLD
    return {"accept": bool(best >= thr), "score": round(best, 3),
            "threshold": round(thr, 3), "normalized": bool(normed)}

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
                        "adaptive": (0 if _adaptive is None else len(_adaptive)), "adaptive_cap": MAX_ADAPT,
                        "samples": len(glob.glob(f"{ENROLL_DIR}/*.wav")),
                        "cohort": (0 if _cohort is None else len(_cohort)),
                        "normalized": _cohort is not None,
                        "theta_accept": round(THETA_ACCEPT, 3),
                        "threshold": (round(THETA_ACCEPT, 3) if _cohort is not None else THRESHOLD)})
        else: self._send({"error": "not found"}, 404)
    def do_POST(self):
        n = int(self.headers.get("Content-Length", 0))
        try: body = json.loads(self.rfile.read(n) or b"{}")
        except Exception: body = {}
        if self.path == "/verify":
            p = body.get("path", "")
            if not p or not os.path.exists(p): self._send({"accept": True, "score": 1.0, "note": "no path — fail open"})
            else: self._send(verify(p))
        elif self.path == "/add":                       # capped auto-grow from a confirmed real command
            p = body.get("path", "")
            self._send(add_sample(p) if p and os.path.exists(p) else {"ok": False, "note": "no path"})
        elif self.path == "/enroll":
            self._send({"ok": True, "samples": do_enroll()})
        elif self.path == "/reenroll_reset":        # clear gallery to rebuild from live wakes
            self._send(reenroll_reset())
        elif self.path == "/reenroll_add":          # force-add a live-wake clip (bypasses ADD_MIN)
            p = body.get("path", "")
            self._send(reenroll_add(p) if p and os.path.exists(p) else {"ok": False, "note": "no path"})
        elif self.path == "/calibrate":             # re-derive theta_accept from the impostor cohort
            self._send(calibrate() or {"ok": False, "note": "no cohort or empty gallery"})
        else: self._send({"error": "not found"}, 404)

class Server(ThreadingHTTPServer):
    # The ear POSTs /verify with a 1.5s client timeout; a CPU-busy ECAPA encode can outrun it, so the
    # ear closes the socket before we reply. socketserver.handle_error would then dump a full traceback
    # ("Exception occurred during processing of request from ...") for what is a benign disconnect —
    # swallow those, but still surface any REAL handler bug.
    def handle_error(self, request, client_address):
        import sys, traceback
        if isinstance(sys.exc_info()[1], (BrokenPipeError, ConnectionResetError)):
            return
        traceback.print_exc()

if __name__ == "__main__":
    load_cohort()          # AS-norm impostor cohort (before enroll, so stats compute)
    load_theta()           # persisted calibrated threshold
    load_enroll()
    load_adaptive()
    _restat_and_calibrate()  # (re)derive theta from cohort vs the loaded gallery
    mode = "AS-norm" if _cohort is not None else "raw-cosine"
    print(f"[speaker] verify service on 127.0.0.1:{PORT} ({mode}, theta_accept={THETA_ACCEPT:.3f})", flush=True)
    Server(("127.0.0.1", PORT), H).serve_forever()
