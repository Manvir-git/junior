I have gathered enough authoritative material and confirmed the key formulas and numbers. Here is the report.

---

# Robust Few-Shot Speaker Verification on On-Device ECAPA-TDNN (SpeechBrain `spkrec-ecapa-voxceleb`)

**Target system.** SpeechBrain's `spkrec-ecapa-voxceleb` produces a **192-dim** embedding; verification is done by **cosine similarity** between embeddings, with the pretrained recipe reporting **EER ≈ 0.80% on VoxCeleb1-test (cleaned)** and a default decision threshold of **0.25** in the `SpeakerRecognition.verify_*` API. That 0.80% is a *clean, matched-condition* number. Your real problem — always-on ear, far-field mic, changing rooms/noise, 3–5 enrollment clips — is the mismatched, few-shot regime, where a fixed cosine threshold silently drifts. Every technique below exists to close that gap.

**Priority order (do them in this order):**
1. **Score normalization (AS-Norm)** — the single biggest robustness win; kills threshold drift across conditions.
2. **Text-dependent (wake-word-locked) verification** — removes phonetic nuisance variance, the biggest lever for few-shot reliability.
3. **Enrollment quality gating** — garbage-in prevention; silence-padded/short clips are the top cause of weak galleries.
4. **Data-driven threshold calibration** — set the operating point from a cohort, not by hand.
5. **Continuous adaptation** — carefully grow the gallery to track the user over time.

Common substrate for all of it: one embedding function.

```python
import torch, torch.nn.functional as F
from speechbrain.inference.speaker import EncoderClassifier

_enc = EncoderClassifier.from_hparams(
    source="speechbrain/spkrec-ecapa-voxceleb",
    run_opts={"device": "cpu"},           # or "mps" on Apple silicon
)

def embed(wav_16k_mono: torch.Tensor) -> torch.Tensor:
    # wav_16k_mono: 1-D float tensor at 16 kHz, ALREADY trimmed to voiced speech
    with torch.no_grad():
        e = _enc.encode_batch(wav_16k_mono.unsqueeze(0)).squeeze()  # [192]
    return F.normalize(e, dim=0)          # length-normalize -> cosine == dot product

def cos(a, b):                            # a,b are length-normalized
    return float(torch.dot(a, b))
```

Length-normalizing once here means every "cosine" downstream is just a dot product, and it matches how AS-Norm cohorts are built (speaker-wise averages of length-normalized embeddings, per the ECAPA-TDNN paper).

---

## 1. Score Normalization — AS-Norm (the biggest win)

### 1.1 The problem it solves: threshold drift

A raw cosine score `s(e,t)` is an **absolute** number. Its distribution shifts with everything that isn't speaker identity: microphone, distance, room reverberation, background noise, codec, even time of day. So a threshold you calibrated in a quiet room at 30 cm is wrong at 3 m in a noisy kitchen — genuine scores sag, imposter scores rise, and false rejects/accepts explode. This is *threshold drift*.

Score normalization converts the absolute score into a **relative** one: "how much does this pair score *compared to how this same enrollment/test scores against a bunch of imposters, right now, in this same condition?*" Because the imposter (cohort) scores are computed against the *same* enrollment and — crucially — the *same test utterance in its current acoustic condition*, condition-dependent offsets and scales are largely subtracted out. The output behaves like a z-score, so **one threshold transfers across conditions and even across users**.

### 1.2 The family (Z / T / S / AS)

Notation: `e` = enrollment embedding, `t` = test embedding, `s(a,b)` = cosine, `I` = imposter cohort (a fixed set of embeddings), `s(e,I)` = the vector of cosines of `e` against every cohort member.

- **Z-norm** (normalize against the *enrollment* side, offline): `s_z = (s(e,t) − μ(s(e,I))) / σ(s(e,I))`. Cohort stats can be precomputed at enrollment. Cheap, but blind to the test condition.
- **T-norm** (normalize against the *test* side, at test time): `s_t = (s(e,t) − μ(s(t,I))) / σ(s(t,I))`. Computed live, so it *does* see the test condition — this is the part that fights condition drift.
- **S-norm** (symmetric, average the two):
  `s_s(e,t) = ½ [ (s(e,t) − μ(s(e,I)))/σ(s(e,I)) + (s(e,t) − μ(s(t,I)))/σ(s(t,I)) ]`
- **AS-Norm (adaptive S-norm)** — the one to ship. Instead of using the *whole* cohort on each side, pick the **top-K most similar** cohort members *per side* and compute μ/σ over only those:

  Let `S_e = topK(s(e,I))`, `S_t = topK(s(t,I))`. Then
  `s_AS(e,t) = ½ [ (s(e,t) − μ(S_e))/σ(S_e) + (s(e,t) − μ(S_t))/σ(S_t) ]`

  (This is the standard AS-norm1; the formula and the top-K construction are exactly as given in the TAS-norm paper's Eq. 1–2 and the ECAPA-TDNN paper.)

**Why adaptive (top-K) beats plain S-norm:** the *nearest* imposters characterize the local neighborhood of the embedding — they are the confusable speakers that actually matter for the decision boundary. Averaging over the whole cohort (including obviously-different speakers) dilutes the estimate. Top-K makes μ/σ track the local score geometry, which is what shifts under condition change.

The ECAPA-TDNN authors build the cohort as the **speaker-wise averages of length-normalized training embeddings** and use cohort size ~**1000** for in-domain VoxCeleb, dropping to a robust **~50** for cross-dataset — a strong hint that **on device you want a small, robust cohort (a few hundred) with a small K**.

### 1.3 Building the on-device cohort

Ship a fixed imposter cohort with the app. Requirements: **many distinct speakers** (diversity matters far more than hours-per-speaker), **one averaged embedding per speaker**, length-normalized. A few hundred speakers is plenty on device; it's ~`N×192` floats (500 speakers ≈ 384 KB in float32, or ~96 KB in int8).

```python
# OFFLINE, once, bundled into the app:
#   for each cohort speaker s: average length-normalized embeddings of several utts,
#   then length-normalize the average.
# cohort: torch.Tensor [N, 192], each row length-normalized.

COHORT = torch.load("cohort_ecapa_400spk.pt")   # [N,192], L2-normalized rows
K = 200 if COHORT.shape[0] >= 400 else max(20, COHORT.shape[0] // 2)

def cohort_scores(x):                 # x: [192] length-normalized
    return COHORT @ x                 # [N] cosines (dot products)

def topk_mu_sigma(scores, k):
    top = torch.topk(scores, k).values
    return top.mean(), top.std(unbiased=False).clamp_min(1e-6)
```

Precompute the **enrollment-side** stats once at enrollment (they never change until the gallery changes):

```python
def enroll_side_stats(enroll_emb, k=K):
    mu_e, sd_e = topk_mu_sigma(cohort_scores(enroll_emb), k)
    return mu_e, sd_e                 # store alongside the gallery vector
```

Test-time AS-norm (this is the hot path on every wake-word event):

```python
def as_norm_score(enroll_emb, mu_e, sd_e, test_emb, k=K):
    raw = cos(enroll_emb, test_emb)
    mu_t, sd_t = topk_mu_sigma(cohort_scores(test_emb), k)      # live, sees current condition
    z_e = (raw - mu_e) / sd_e
    z_t = (raw - mu_t) / sd_t
    return 0.5 * (z_e + z_t)
```

Cost per verification: one `[N,192]·[192]` matvec (~77k MACs for N=400) plus a top-K — negligible on any phone/Mac. **This is the highest ROI change you can make.**

With a **multi-vector gallery** (recommended, §3), score the test against each gallery vector, AS-norm each, and pool (max or top-2 mean):

```python
def verify(gallery, test_emb):        # gallery: list of (emb, mu_e, sd_e)
    scores = [as_norm_score(g_emb, mu_e, sd_e, test_emb)
              for (g_emb, mu_e, sd_e) in gallery]
    scores.sort(reverse=True)
    return sum(scores[:2]) / len(scores[:2])   # top-2 mean: robust to one bad enroll clip
```

**Note on TAS-Norm** (trainable AS-norm, arXiv 2504.04512): replaces the fixed cohort with *learnable* impostor embeddings fine-tuned by simulating evaluation, reporting ~4% EER / ~11% minDCF relative improvement over standard AS-norm on VoxCeleb1-O. It needs a training step and adds little for an on-device few-shot system — **standard AS-norm is the pragmatic choice**; keep TAS-norm as a later optimization only if you can train.

---

## 2. Text-Dependent vs Text-Independent

### 2.1 Why fixing the phrase helps so much in few-shot

An embedding encodes speaker identity **plus** phonetic content, channel, and emotion. In *text-independent* verification the phonetic content differs between enrollment and test, so a chunk of the embedding-to-embedding distance is just "different words," which is nuisance. With only 3–5 enrollment clips you can't average that nuisance away.

If you **fix the phrase** (the wake word, e.g., "Hey Junior") for both enrollment and every verification, the phonetic content is (nearly) constant, so the residual variation between a genuine enrollment and a genuine test is dominated by *speaker + condition*. That (a) tightens the genuine-score distribution, (b) widens genuine-vs-imposter separation, and (c) makes a handful of enrollment clips far more representative. This is exactly why smart-speaker wake-word verification ("Alexa", "Hey Siri") is text-dependent — it's the standard trick for reliable few-shot verification, and it composes perfectly with AS-norm.

### 2.2 Doing text-dependent verification with a text-independent ECAPA

ECAPA-TDNN is trained text-independently, but you get text-dependent *behavior* by controlling **what audio it ever sees**:

1. **Lexical gate first, then verify.** Run your wake-word detector (KWS). Only when it fires do you (a) take the exact audio span it fired on and (b) embed *that span only*. This guarantees the verified audio is always the wake word — content is held constant "for free."
2. **Enroll on the same phrase.** Enrollment = several clean repetitions of the *wake word*, embedded the same way (KWS-aligned span, VAD-trimmed). Never enroll on free speech if you verify on the wake word — that reintroduces the text mismatch you're trying to remove.
3. **Align/trim consistently.** Use the KWS end-pointer (or a forced-aligner) to cut the span to the phrase with a small, *fixed* margin (e.g., +100 ms each side), so enrollment and test spans are comparable in length and content. Consistent duration matters — ECAPA scores are duration-sensitive.
4. **Optional phrase-consistency check.** Because the phrase is fixed, genuine same-phrase pairs cluster tightly; you can add a cheap secondary gate that rejects spans whose *duration* or *phone-posterior profile* is far from the enrolled phrase (guards against a replay of a different word). Keep it lightweight.

```python
def on_wake_event(audio_stream):
    fired, span = kws.detect(audio_stream)        # keyword spotter end-points the phrase
    if not fired:
        return
    seg = trim_to_voiced(span, pad_ms=100)        # VAD trim, fixed margins (see §3)
    if not passes_quality(seg):                   # §3 gates
        return REQUEST_RETRY                       # "didn't catch that"
    test_emb = embed(seg)
    score = verify(user_gallery, test_emb)         # AS-norm inside (§1)
    return ACCEPT if score >= THRESHOLD else REJECT
```

**Net effect:** text-dependent + AS-norm is the combination that makes a 3–5-shot gallery behave reliably. For a *2FA / voiceprint* use case this is also the safer design (a fixed challenge phrase + liveness beats free-form).

---

## 3. Enrollment Quality

Few-shot means each enrollment clip carries huge weight — one bad clip poisons the gallery. Gate hard at enrollment.

### 3.1 VAD + minimum voiced duration (kill silence-padded embeddings)

The classic failure: you feed a fixed-length window that is mostly silence/noise; ECAPA's attentive-stat pooling then averages over frames that carry no speaker info, and the embedding drifts toward a generic "silence" centroid — weak, low-discrimination, and unstable. **Always trim to voiced frames and enforce a minimum.** Research consistently finds embedding quality tracks the amount of *actual speech*: longer/voiced inputs give more confident, more stable embeddings; the count of VAD-detected speech frames is itself a standard quality measure.

Rules of thumb:
- **Text-dependent (wake word):** require the voiced span to cover the whole phrase, typically **≥ 0.6–1.0 s** of voiced audio. Reject clipped/half-caught wakes.
- **Text-independent enrollment:** require **≥ 1.5–2 s** of *voiced* speech per clip (not wall-clock).
- Never pad with silence to hit a length; trim instead. If too short, ask for a re-take.

```python
import numpy as np

def trim_to_voiced(wav, sr=16000, pad_ms=100, frame_ms=20, thresh_db=-35):
    # replace with a real VAD (webrtcvad / silero) in production
    fl = int(sr*frame_ms/1000)
    frames = wav.unfold(0, fl, fl)
    energy_db = 10*torch.log10((frames.pow(2).mean(1) + 1e-9))
    voiced = energy_db > thresh_db
    if voiced.sum() == 0: return None
    idx = torch.nonzero(voiced).squeeze(1)
    pad = int(sr*pad_ms/1000)
    lo = max(0, idx.min().item()*fl - pad)
    hi = min(len(wav), (idx.max().item()+1)*fl + pad)
    return wav[lo:hi], float(voiced.sum())*frame_ms/1000.0   # (segment, voiced_seconds)

def passes_quality(seg_and_dur, min_voiced_s=1.5, min_snr_db=6.0, max_clip_frac=0.01):
    seg, voiced_s = seg_and_dur
    if voiced_s < min_voiced_s:              return False   # too little real speech
    if clipping_fraction(seg) > max_clip_frac: return False # mic overload / distortion
    if est_snr_db(seg) < min_snr_db:         return False   # too noisy to enroll
    return True
```

### 3.2 Embedding-magnitude as a free quality signal

Embeddings from softmax/AAM-softmax-trained extractors carry quality info in their **pre-normalization L2 magnitude** — small magnitude ⇔ lower-quality/uncertain utterance. Capture the norm *before* you length-normalize and use it as a soft quality gate / weight:

```python
def embed_with_quality(seg):
    e_raw = _enc.encode_batch(seg.unsqueeze(0)).squeeze()   # BEFORE normalize
    q = float(e_raw.norm())                                  # quality proxy
    return F.normalize(e_raw, dim=0), q
```

Use `q` to (a) reject the weakest clips and (b) weight clips when forming a centroid. (SNR, duration, and this magnitude are the same signals used in quality-aware score calibration systems such as IDLAB's VoxSRC-20 submission.)

### 3.3 Multi-condition enrollment + consistency filtering

- **Multi-condition:** deliberately collect enrollment clips across the conditions the device will see — near/far from mic, quiet/noisy, morning/evening, different rooms. Diversity in enrollment is what lets a fixed threshold generalize; a gallery recorded once, up close, in silence will over-fit that one condition.
- **Keep a multi-vector gallery, not just a centroid.** Store the individual clean exemplars (say up to 5–8) *and* optionally their centroid. Multi-vector + top-2 pooling (§1.3) is robust to one off clip and to condition variety; a single averaged centroid throws that away.
- **Consistency filter (drop outliers/wrong-speaker):** after collecting clips, compute pairwise cosine; any clip whose median similarity to the others is an outlier is probably corrupted or a different speaker — drop it and ask for a replacement.

```python
def build_gallery(clips):                     # clips: list of raw wavs
    embs, quals = [], []
    for c in clips:
        seg = trim_to_voiced(c)
        if seg is None or not passes_quality(seg): continue
        e, q = embed_with_quality(seg[0]); embs.append(e); quals.append(q)
    if len(embs) < 2: raise NeedMoreEnrollment()

    E = torch.stack(embs)                      # [M,192]
    S = E @ E.T                                 # pairwise cosine
    med = (S.sum(1) - 1.0) / (len(embs) - 1)    # mean sim to others, excl. self
    keep = med > (med.median() - 2*med.std())   # drop consistency outliers
    E = E[keep]

    gallery = []
    for e in E:
        mu_e, sd_e = enroll_side_stats(e)        # precompute AS-norm enroll stats (§1)
        gallery.append((e, mu_e, sd_e))
    return gallery
```

---

## 4. Continuous Adaptation (safe online gallery growth)

Voices and habitual conditions drift over weeks; a frozen gallery slowly loses recall. You can adapt online, but the hazard is **template poisoning** — quietly absorbing an imposter or a corrupted clip — and **threshold divergence**, where the accept threshold ceases to be optimal after repeated updates (a well-documented failure of naive adaptive-template schemes). Guard against both.

**Rules (double-threshold, quality-gated, anchored, capped):**

1. **Update threshold ≫ accept threshold (hysteresis).** Only adapt on *very confident* accepts. Accept at `θ_accept`; only consider adding to the gallery if `score ≥ θ_update`, with `θ_update` set well above `θ_accept` (e.g., at a cohort FAR of ~0.1%). This keeps boundary-region (possibly-imposter) samples out of the gallery. This double-threshold / quality-aware gate is the core idea behind quality-aware online template update.
2. **Same quality gates as enrollment.** VAD, min voiced duration, SNR, embedding-magnitude — a confident *score* on a *bad* clip still shouldn't enter the gallery.
3. **Anchor the original enrollment.** Mark the enrollment exemplars as **immutable**; never evict them. Adapted templates only *supplement*. If every future template is drifting, the anchors keep you honest and provide a poisoning tripwire (see 5).
4. **Cap size + diversity-prune.** Keep a bounded adaptive set (e.g., ≤ 8 adaptive + the frozen anchors). When full, evict the *most redundant* adaptive template (highest similarity to the rest) so you retain condition diversity rather than N copies of the same easy condition. FIFO is the simpler fallback.
5. **Anti-poisoning re-check.** Before admitting a candidate, require it to also score decently against the **anchor** set (not just against a possibly-already-drifted adaptive template). Reject candidates that are only supported by recently-added templates — that's how slow drift/poisoning creeps in.
6. **Recalibrate on change.** Every time the gallery changes, recompute AS-norm enroll-side stats for new vectors and re-run threshold calibration (§5). Rate-limit adaptation (e.g., at most one add per day) so thresholds can't diverge fast.

```python
THETA_ACCEPT = None    # from §5 (target FAR ~1%)
THETA_UPDATE = None    # from §5 (target FAR ~0.1%), STRICTLY > THETA_ACCEPT
MAX_ADAPTIVE = 8

def maybe_adapt(gallery, anchors, seg, test_emb, score):
    if score < THETA_UPDATE:                      return gallery      # not confident enough
    if not passes_quality(trim_to_voiced_pair(seg)): return gallery   # quality gate
    # anti-poisoning: must also be supported by the FROZEN anchors
    anchor_score = max(as_norm_score(a, mu, sd, test_emb) for (a,mu,sd) in anchors)
    if anchor_score < THETA_ACCEPT:               return gallery

    mu_e, sd_e = enroll_side_stats(test_emb)
    adaptive = gallery[len(anchors):] + [(test_emb, mu_e, sd_e)]
    if len(adaptive) > MAX_ADAPTIVE:
        adaptive = diversity_prune(adaptive, MAX_ADAPTIVE)  # drop most-redundant
    new_gallery = gallery[:len(anchors)] + adaptive
    recalibrate_thresholds(new_gallery)           # §5, keeps threshold from diverging
    return new_gallery
```

A gentler alternative to adding vectors is a **decayed centroid** per condition-cluster: `c ← normalize((1−α)·c + α·e_new)` with small `α` (e.g., 0.05) — but the multi-vector + prune scheme above preserves condition diversity better and is easier to audit/rollback.

---

## 5. Threshold Calibration (set it from data, not by hand)

A hand-picked constant (like the recipe's 0.25) is calibrated for VoxCeleb-clean and for *raw* cosine. Once you (a) switch to AS-norm scores and (b) run in your own acoustic conditions with your own few enrollment clips, that constant is meaningless. Derive the threshold from two on-device score distributions:

- **Genuine proxy — enrollment self-similarity (leave-one-out):** score each enrollment clip against the *rest* of the gallery, with AS-norm. This estimates the same-speaker score distribution *for this user, in this gallery*.
- **Imposter proxy — the cohort:** score each cohort speaker's embedding against the gallery, with AS-norm. Because cohort speakers are, by construction, not the user, these are genuine imposter trials. The fraction exceeding a candidate threshold ≈ **FAR** at that threshold.

Then choose the operating point by policy:
- **EER point** — where FAR(θ) = FRR(θ). Balanced; good default for convenience features.
- **Target-FAR point** — pick the θ that gives a chosen FAR on the cohort (e.g., FAR = 1% for `θ_accept`, 0.1% for `θ_update`). **For a 2FA / voiceprint-security lane, use target-FAR, not EER** — you care far more about false accepts, and you should pair it with the text-dependent challenge phrase and a liveness/anti-replay check.

```python
def loo_genuine_scores(gallery):
    scores = []
    for i, (e_i, _, _) in enumerate(gallery):
        rest = gallery[:i] + gallery[i+1:]
        scores.append(verify(rest, e_i))          # AS-norm, top-2 pooled
    return torch.tensor(scores)

def cohort_impostor_scores(gallery):
    return torch.tensor([verify(gallery, COHORT[j]) for j in range(COHORT.shape[0])])

def calibrate(gallery, target_far_accept=0.01, target_far_update=0.001):
    gen = loo_genuine_scores(gallery)
    imp = cohort_impostor_scores(gallery)

    def theta_for_far(far):                         # smallest θ with FAR<=far on cohort
        s = torch.sort(imp, descending=True).values
        idx = int(far * len(s))
        return float(s[min(idx, len(s)-1)])

    theta_accept = theta_for_far(target_far_accept)
    theta_update = max(theta_for_far(target_far_update), theta_accept + 0.5)
    frr = float((gen < theta_accept).float().mean())    # sanity: expected false-reject rate
    return theta_accept, theta_update, frr
```

Practical notes:
- **AS-norm makes the threshold portable.** Because AS-norm outputs a z-score-like quantity, a threshold expressed as "FAR=1% on the cohort" transfers across users and conditions far better than a raw-cosine constant — this is the payoff of §1.
- **Guard against tiny galleries.** With only 3–5 clips the LOO genuine estimate is noisy; smooth it (e.g., blend with a population prior) and prefer the target-FAR side, which depends on the cohort (hundreds of trials), not on the handful of genuine ones.
- **Re-calibrate whenever the gallery changes** (§4) and cap adaptation rate so the operating point can't drift.
- **Log both distributions** so you can watch for drift/regressions over time (a rising cohort tail = your imposter distribution is creeping toward the boundary → tighten).

---

## 6. Putting it together (end-to-end recipe)

1. **Enroll** several *wake-word* repetitions across conditions → VAD-trim, quality-gate, consistency-filter → **multi-vector gallery** with per-vector AS-norm enroll-stats and immutable **anchors** (§2, §3).
2. **Calibrate** `θ_accept` (FAR≈1%) and `θ_update` (FAR≈0.1%) from LOO-genuine vs cohort-imposter AS-norm scores (§5).
3. **Verify** on every wake event: KWS end-points the phrase → VAD-trim → quality gate → embed → per-gallery **AS-norm** → top-2 pool → compare to `θ_accept` (§1, §2).
4. **Adapt** on very-confident, anchor-supported, quality-passing accepts only; cap + diversity-prune; recalibrate; rate-limit (§4).
5. For **2FA/security**: target-FAR operating point + fixed challenge phrase + liveness/anti-replay; never rely on the cosine constant alone.

**If you do only one thing: add AS-Norm with a small bundled cohort (§1).** It converts fragile absolute cosines into condition-stable relative scores and is the difference between "works in the room I enrolled in" and "works everywhere."

---

## Sources

- [ECAPA-TDNN (Desplanques et al., 2020) — arXiv 2005.07143](https://arxiv.org/pdf/2005.07143) — adaptive s-norm with speaker-averaged length-normalized cohort; cohort size 1000 (in-domain) / 50 (cross-dataset); cosine scoring.
- [Trainable Adaptive Score Normalization (TAS-norm) — arXiv 2504.04512](https://arxiv.org/abs/2504.04512) ([HTML](https://arxiv.org/html/2504.04512)) — exact S-norm/AS-norm formulas, top-K cohort construction, learnable-cohort extension.
- [SpeechBrain `spkrec-ecapa-voxceleb` model card (Hugging Face)](https://huggingface.co/speechbrain/spkrec-ecapa-voxceleb) — EER 0.80% on VoxCeleb1-test cleaned; cosine-distance verification; 1/0 same-speaker decision.
- [IDLAB VoxSRC-20: Large-Margin Fine-Tuning and Quality-Aware Score Calibration — arXiv 2010.11255](https://arxiv.org/pdf/2010.11255) — duration/SNR/embedding-magnitude as quality signals for calibration.
- [Few-shot short-utterance speaker verification using meta-learning — PMC10280689](https://pmc.ncbi.nlm.nih.gov/articles/PMC10280689/) — ECAPA prototypical/few-shot enrollment framing.
- [End-to-End Attention-based Text-Dependent Speaker Verification — arXiv 1701.00562](https://arxiv.org/pdf/1701.00562) and [Voice-Conversion Augmentation for Text-Dependent SV — arXiv 2011.10710](https://arxiv.org/pdf/2011.10710) — why fixed-phrase (wake-word) verification improves reliability.
- [Adaptive Speaker Embedding Self-Augmentation for PVAD with short enrollment — arXiv 2601.12769](https://arxiv.org/html/2601.12769) and [Stabilizing Short-Duration SV with Hybrid Enrollment — arXiv 2606.16115](https://arxiv.org/html/2606.16115) — enrollment duration vs embedding stability; VAD/voiced-frame quality measures.
- [Quality-Aware Template Update for Online Speaker Verification (Uppsala, diva2:2080552)](https://uu.diva-portal.org/smash/get/diva2:2080552/FULLTEXT01.pdf) and [Efficient online/offline template update mechanisms — Speech Communication 2016](https://www.sciencedirect.com/science/article/abs/pii/S0045790615004309) — double-threshold quality-gated updates; acceptance-threshold divergence risk.
- [Score-Normalization reference implementation (NIST-SRE-2019, GitHub notebook)](https://github.com/noiseux1523/NIST-SRE-2019/blob/master/Score-Normalization.ipynb) — worked Z/T/S/AS-norm code to adapt.