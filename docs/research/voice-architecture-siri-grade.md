I've read the full system. Here is the concrete architecture.

---

# Making the JuniorEar speaker gate Siri-grade (5–6 samples, changing conditions)

## What your code actually does today (the three defects, from the source)

- `speakerVerify.py:153 verify()` scores **arbitrary command/wake audio** by **MAX cosine to the gallery** against a **hardcoded `THRESHOLD=0.28`** (`:26`), with a `dynamicBar()` noise hack in Swift (`Ear.swift:638`). This is **text-independent verification with a fixed cosine threshold** — the exact failure mode all three research briefs identify: phonetic + duration + channel variance swamp the speaker axis, and one global cosine constant cannot hold across rooms.
- `Ear.swift:724 verifyCommandThenRun()` runs the *strict* gate (`bar 0.35`) on **`recentRawMic(2.5)` of the arbitrary command** — the worst case. You are verifying speaker identity on 2.5s of unknown words. This is where genuine-Manvir scores will sag below the bar in a new room.
- No score normalization, no impostor cohort, no data-derived threshold. `MacWakeDetector.handleHit(conf, streamTime:)` already knows the **exact stream-time of the wake** (`MacWakeDetector.swift:115`) but throws it away — `onWake` only forwards `conf`. So you *have* the wake-segment boundary and aren't using it.

The good news: your just-shipped live re-enrollment (`reenroll_add`, capturing on the raw-mic verify path) and capped adaptive gallery are exactly right and are the foundation the rest bolts onto.

---

## KEEP / CHANGE / ADD

**KEEP (already correct):**
- Raw-mic ring for enroll+verify (`recentRawMic`, `Ear.swift:335`) — the enroll/verify distribution match is the single most important thing and you fixed it.
- Gallery of vectors + MAX-cosine over the gallery (not cosine-to-centroid) — `full_gallery()`, `verify()`. Multi-vector is right; keep it, add AS-norm on top.
- Capped adaptive growth with a *high* add bar (`ADD_MIN=0.45`, `MAX_ADAPT=20`) — this is Apple's implicit-enrollment 5→40 lever. Keep, but gate it harder (below).
- Fail-open when the service is down (`verify()` note, `Ear.swift:657`) — correct for a convenience gate.
- RMS-normalization before encode (`_encode`, `:37`) and L2-normalize — correct; it's your length-norm.
- Best-window scoring stays useful, but its role changes (see text-dependent).

**CHANGE:**
1. **Verify the WAKE-WORD segment, not the command.** Move the *authoritative* speaker decision onto the ~0.6–0.8s wake segment (text-dependent). Demote `verifyCommandThenRun` to a fail-open secondary or delete it. This is (a) below and the biggest single change.
2. **Replace the fixed 0.28 + `dynamicBar()` with AS-norm score + a data-calibrated threshold.** Kill the `dynamicBar` noise-slope hack — AS-norm subsumes it properly (condition shifts the cohort too, so the normalized score stays put).
3. **Tighten the reenroll/verify capture window to match** (both ~0.8s wake-aligned, not 1.5s), so enrollment and test share duration as well as channel.

**ADD:**
4. AS-norm with a bundled VoxCeleb impostor cohort (§b).
5. Data-driven `θ_accept` / `θ_update` calibration endpoint (§c).
6. Enrollment quality gate (VAD voiced-seconds + SNR + embedding-magnitude) and a consistency filter on the 5–6 samples.
7. Anchor the original 5–6 enrollment vectors as **immutable**; adaptive growth (a) requires `score ≥ θ_update` (well above accept) and (b) must also clear the frozen anchors (anti-poisoning).

---

## (a) Text-dependent verification on the wake segment — concretely

You already run wake-word detection and it end-points the phrase. Exploit it so the ECAPA model *only ever sees "junior"* on both enrollment and every verification. That holds phonetic + duration variance constant — the whole reason Siri/Google/Alexa wake verification works with a handful of samples.

**Swift — plumb the wake stream-time through and capture the wake-aligned segment:**

`MacWakeDetector.swift:136` — change the callback to carry the time it already has:
```swift
var onWake: ((Double, Double) -> Void)?          // (conf, streamTime)
// in handleHit(...): DispatchQueue.main.async { self.onWake?(conf, streamTime) }
```

`Ear.swift:462` and `onNeuralWake` — accept the stream time and derive the segment. The wake word is the audio immediately *ending* at the fire; grab a tight, fixed window instead of `recentRawMic(1.5)`:
```swift
wakeDetector.onWake = { [weak self] conf, t in self?.onNeuralWake(conf, wakeTime: t) }
```
Add a wake-aligned extractor next to `recentRawMic` (map stream-time → raw ring offset; you keep `framePos` in the detector and `rawMicRingW` here, so compute the lag and pull `[t-0.7s … t+0.15s]`). If exact frame-mapping is fiddly, approximate: at wake, the phrase is the last ~0.8s, so **`recentRawMic(0.85)`** is the wake segment. Use that everywhere:

- `verifySpeakerThenAccept` (`:642`): capture **0.85s** (was 1.5), verify → this becomes the **only** speaker decision.
- `reenrollCapture` (`:789`): capture **0.85s** (was 1.5) so enrollment == test duration/content.
- **Delete or demote `verifyCommandThenRun`** (`:724`): it verifies 2.5s of arbitrary command = text-independent trap. Keep the *word gate* (`heardWakeWord`, SFSpeech) and the *text-veto* (`commandMatchesSpeakers`) — those stay. But the "is it Manvir?" decision should be made once, on the wake word, at `acceptWake` time. If you want a belt-and-suspenders command check, make it **fail-open and advisory only** (log, never block), because you cannot calibrate a fixed threshold on arbitrary content.

**Python — the phrase is now fixed, so best-window still helps but for a different reason:** keep the sliding 1.5s/0.5s windows in `verify()` only as a *robustness-to-misalignment* measure, but cap the window to the phrase length (~0.8s) so you're not pooling silence. The `_encode` silence guard (`:41`) already rejects silent windows — good.

**Optional cheap phrase-consistency guard:** since the phrase is fixed, genuine wake segments cluster tightly in duration. Reject segments whose voiced-duration is far from the enrolled median (guards replay of a different word). Lightweight, add in `verify()`.

Net effect: you convert an inherently text-independent gate into a text-dependent one *for free*, using the wake time you already compute.

---

## (b) AS-Norm with an impostor cohort — concrete code for `speakerVerify.py`

This is the highest-ROI change. It converts absolute cosines (which drift room-to-room) into z-score-like relative scores, so **one threshold transfers across conditions**. Ship a fixed VoxCeleb cohort (no PII — speaker-average embeddings only).

**One-time, offline:** build `cohort_ecapa.npy` = `[N,192]`, each row the L2-normalized mean of several VoxCeleb utterances per speaker, N≈200–400.

**Add to `speakerVerify.py`:**
```python
COHORT_FILE = f"{HOME}/.junior/cohort_ecapa.npy"
_cohort = None            # [N,192] L2-normalized rows
K = 200                   # top-K adaptive cohort per side

def load_cohort():
    global _cohort, K
    if os.path.exists(COHORT_FILE):
        _cohort = np.load(COHORT_FILE)
        K = min(200, max(20, len(_cohort)//2))
        print(f"[speaker] cohort {_cohort.shape}, K={K}", flush=True)

def _topk_mu_sig(scores, k):
    top = np.sort(scores)[-k:]
    return float(top.mean()), float(max(top.std(), 1e-6))

# enroll-side stats: precompute ONCE per gallery vector (they change only when the gallery changes)
def enroll_side_stats(g):                 # g: [192]
    return _topk_mu_sig(_cohort @ g, K)

def as_norm(g, mu_e, sig_e, t):           # g, t length-normalized [192]
    raw = float(g @ t)
    mu_t, sig_t = _topk_mu_sig(_cohort @ t, K)
    return 0.5 * ((raw - mu_e)/sig_e + (raw - mu_t)/sig_t)
```

Store `(mu_e, sig_e)` alongside each gallery/adaptive vector (recompute in `reenroll_add`, `add_sample`, `do_enroll`). Then rewrite the scoring loop in `verify()` to AS-norm each gallery vector and **top-2 mean pool** (robust to one bad enrollment clip) instead of raw MAX:
```python
def score_test(t):                        # t: [192], one window's embedding
    if _cohort is None:                   # graceful fallback: old raw-cosine MAX
        return float(np.max(full_gallery() @ t))
    ss = sorted((as_norm(g, mu, sig, t) for (g, mu, sig) in GALLERY_WITH_STATS), reverse=True)
    return sum(ss[:2]) / len(ss[:2])
```
Cost: one `[N,192]·[192]` matvec + a top-K per window — negligible on CPU, well inside your 1.5s socket budget. Fall back to raw MAX if the cohort file is absent so you never regress to "locked out."

---

## (c) Threshold calibration from data (replace 0.28)

0.28 was eyeballed on one measured gap and is meaningless once you switch to AS-norm scores and run in Manvir's real rooms. Derive it per-gallery from two on-device distributions, and expose it via a `/calibrate` endpoint that runs on every gallery change (end of `reenroll`, and after each adaptive add).

```python
def loo_genuine():                        # same-speaker proxy: each enroll vs the REST
    out = []
    for i,(g,_,_) in enumerate(GALLERY_WITH_STATS):
        rest = GALLERY_WITH_STATS[:i] + GALLERY_WITH_STATS[i+1:]
        out.append(max(as_norm(gg,mu,sig,g) for (gg,mu,sig) in rest))
    return np.array(out)

def cohort_impostor():                     # impostor proxy: cohort speakers vs gallery
    return np.array([max(as_norm(g,mu,sig,_cohort[j]) for (g,mu,sig) in GALLERY_WITH_STATS)
                     for j in range(len(_cohort))])

def calibrate(far_accept=0.03, far_update=0.003):
    imp = np.sort(cohort_impostor())[::-1]
    theta = lambda far: float(imp[min(int(far*len(imp)), len(imp)-1)])
    ta = theta(far_accept)
    tu = max(theta(far_update), ta + 0.5)  # update bar strictly above accept (hysteresis)
    frr = float((loo_genuine() < ta).mean())   # sanity: expected false-reject
    return {"theta_accept": ta, "theta_update": tu, "frr": round(frr,3)}
```
- For a **convenience wake**, `far_accept ≈ 3%` (favor recall — a missed wake is worse than a rare media slip, per your `acceptWake` notes). For the **voiceprint-2FA lane** in your roadmap, use a much tighter target-FAR (0.1%) + liveness, not EER.
- Persist `theta_accept`/`theta_update`; have Swift read them from `/health` instead of `juniorWakeSpk`/`juniorCmdSpk` defaults. **Delete `dynamicBar()`** (`Ear.swift:638`) — AS-norm handles condition drift correctly; the noise-slope hack was compensating for exactly what AS-norm fixes.
- With only 5–6 clips the LOO genuine estimate is noisy — prefer the cohort (hundreds of impostor trials) side for setting the operating point, which the code above does.

**Enrollment quality gate (add to `embed`/`reenroll_add`):** require voiced-seconds ≥ ~0.6s (VAD, not wall-clock — your `librosa.effects.trim` is a start; a real webrtcvad/silero is better), reject clipping, and capture the pre-normalization L2 magnitude in `_encode` (before `e/n`) as a soft quality weight — small magnitude ⇒ drop the clip. Add a consistency filter after the 6 reenroll captures: pairwise cosine, drop any clip whose median similarity to the others is a >2σ outlier (wrong-speaker/corrupt), ask for a replacement. This is what stops one bad clip from poisoning a 6-vector gallery.

**Anti-poisoning for adaptive growth (`add_sample`, `:110`):** raise the bar from `ADD_MIN=0.45` to `score ≥ theta_update` (well above accept), AND require the candidate to also clear the **frozen anchor** set (mark the reenroll-6 immutable; never evict them; evict only the most-redundant *adaptive* vector when capped). Recompute enroll-side stats + recalibrate on every add. Rate-limit to ~1 add/hour so the threshold can't diverge.

---

## Ranked action list (highest ROI first)

1. **AS-Norm + bundled VoxCeleb cohort** (`speakerVerify.py`: `load_cohort`, `as_norm`, `score_test`; ship `cohort_ecapa.npy`). Single biggest robustness win; makes any threshold mean the same thing near-field/far-field/noisy. Falls back to raw-cosine MAX if the cohort is missing.
2. **Text-dependent: verify the wake segment only** (`MacWakeDetector.onWake` → carry `streamTime`; `Ear.swift` capture `~0.85s` wake-aligned in `verifySpeakerThenAccept` + `reenrollCapture`; **demote `verifyCommandThenRun` to advisory fail-open**). Removes phonetic/duration variance — the core reason few-shot works for Siri.
3. **Data-calibrated `θ_accept`/`θ_update`** (`/calibrate` on every gallery change; Swift reads them from `/health`; **delete `dynamicBar`** and the `juniorWakeSpk`/`juniorCmdSpk` magic numbers). Retires the meaningless 0.28.
4. **Enrollment quality gate + consistency filter** (voiced-seconds ≥0.6s VAD, clipping/SNR reject, pre-norm magnitude weight, drop outlier clips). Prevents one bad clip poisoning a 6-vector gallery — cheap, high-value given few-shot.
5. **Harden adaptive growth into safe implicit enrollment** (immutable anchors; add only if `≥θ_update` AND clears anchors; diversity-prune not FIFO; recalibrate + rate-limit). This is Apple's 5→40 implicit-enrollment lever — the thing that actually buys room/distance robustness over weeks. You have the plumbing (`add_sample`), just tighten the gates.
6. **Top-2-mean pooling** over AS-normed gallery scores instead of raw MAX (`score_test`). One-line robustness to a single off gallery vector.
7. **(2FA lane only, later)** target-FAR≈0.1% operating point + fixed challenge phrase + liveness/anti-replay; and optionally a per-household logistic adapter if other voices in the room prove confusable (open-set margin: accept top-1 only if it beats runner-up by a margin).

Do 1+2+3 together — they're the direct antidote to "text-independent + fixed cosine threshold," and they're what turn your working re-enrollment into a gate that survives changing conditions. 4–5 make it durable over time; 6–7 are polish and the security lane.

Files: `/Users/manvirsingh/Documents/junior/src/tools/speakerVerify.py`, `/Users/manvirsingh/Documents/junior/mac_app/JuniorEar/Ear.swift`, `/Users/manvirsingh/Documents/junior/mac_app/JuniorEar/MacWakeDetector.swift`. No cohort file exists yet (`~/.junior/cohort_ecapa.npy`) — building it is the one new offline asset required.