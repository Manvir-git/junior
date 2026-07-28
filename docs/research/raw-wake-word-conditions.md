I have enough from primary sources. Here is the report.

---

# Robust Always-On Wake-Word + Speaker-ID: What Production Systems Do That a Single Gallery + Fixed Threshold Doesn't

## TL;DR — why the naive design breaks

A naive pipeline — extract one ECAPA embedding, cosine it against one enrollment gallery vector, accept if `cos > τ_fixed` — fails in the field because **raw cosine scores are not stable across acoustic conditions**. The same speaker's embedding drifts with distance (SNR falls), room (reverberation smears the tail), mic/channel, and utterance length. A threshold tuned in a quiet near-field enrollment room is simultaneously too tight far-field (false rejects when you mumble across the room) and too loose in another household member's voice range (false accepts). Production systems don't fight this with one better threshold; they attack it on five fronts: **(1) gate what reaches the scorer** (VAD + energy/SNR), **(2) normalize the input** (CMVN, length-norm), **(3) normalize the score** (cohort/AS-Norm so the threshold means the same thing everywhere), **(4) enroll across conditions + augment**, and **(5) adapt the profile/decision over time and per-household**. Below, each named system, then the cross-cutting mechanisms, then concrete ECAPA takeaways.

---

## Part 1 — What the named production systems actually do

### Picovoice Porcupine (wake word)
- **Tunable operating point, not a magic threshold.** Sensitivity is a `[0,1]` knob (default 0.5). Higher sensitivity → fewer misses at the cost of more false alarms. Picovoice frames this explicitly as picking a point on an **ROC curve** that trades false-reject rate (FRR) against false-accept rate (FAR) — i.e., the "threshold" is an application-level *policy choice*, and they publish the whole curve rather than shipping one number. ([Porcupine FAQ](https://picovoice.ai/docs/faq/porcupine/), [Porcupine Web API](https://picovoice.ai/docs/api/porcupine-web/))
- **Robustness comes from the training distribution, not the threshold.** The DNN is "trained in real-world environments" and benchmarked *in the presence of background speech and ambient noise*, reporting 97%+ detection with <1 false alarm per 10 hours under noise. The robustness is baked into the model via multi-condition data, so the runtime threshold can stay fixed. ([Porcupine product page](https://picovoice.ai/products/voice/wake-word/), [GitHub](https://github.com/Picovoice/porcupine))
- **Takeaway for you:** wake and ID are *staged* — wake is a cheap high-recall gate; the expensive speaker check runs only on wake-positive frames.

### Picovoice Eagle (speaker recognition) — the closest analog to your ECAPA system
- **Two distinct stages: a Profiler (enroll) and a recognizer.** Enrollment is *iterative*: you call `enroll()` repeatedly with different utterances; it returns a **completion percentage** and only reaches 100% when it has accumulated enough *good* speech, then you `export()` a compact Profile. This is multi-utterance enrollment by construction, not a single snapshot. ([Eagle GitHub](https://github.com/Picovoice/eagle), [Eagle Python API](https://picovoice.ai/docs/api/eagle-python/))
- **Per-utterance quality gating during enrollment.** The Profiler gives real-time feedback and requires: single speaker, normal voice, no other speakers, no background noise, quiet room. Utterances that fail quality are *rejected and don't count toward 100%* — so the gallery is built only from clean material. The documented feedback categories cover audio-too-short, other/unknown-speakers-detected, no-voice-found, and generic quality issues. This is a **quality gate the naive design lacks entirely**. ([Eagle Python API](https://picovoice.ai/docs/api/eagle-python/), [Eagle Android API](https://picovoice.ai/docs/api/eagle-android/))
- **Text-independent, streaming, multi-speaker scoring.** `process()` runs frame-by-frame and returns a **vector of similarity scores in `[0,1]`, one per enrolled profile** — it's inherently a *comparative* problem (who among the enrolled is this?), not one absolute cosine. ([Eagle GitHub](https://github.com/Picovoice/eagle), [Android API](https://picovoice.ai/docs/api/eagle-android/))
- **The decision threshold is left to the application** — Eagle deliberately returns raw per-speaker likelihoods and lets you decide, which is the hook where you'd apply score normalization / margin logic (see Part 2). ([Eagle product page](https://picovoice.ai/products/voice/speaker-recognition/))

### openWakeWord (open-source, the most transparent design)
Three concrete robustness mechanisms, all of which a single-gallery/fixed-threshold design lacks:
- **VAD gating.** Ships a Silero VAD; setting `vad_threshold` means a wake positive is only emitted **when the VAD simultaneously scores speech above threshold**, which "significantly reduce[s] false-positive activations in the presence of non-speech noise." Non-speech transients (clatter, music, HVAC) never reach the classifier. ([openWakeWord GitHub](https://github.com/dscripka/openWakeWord))
- **Noise suppression front-end.** Optional Speex noise suppression (`enable_speex_noise_suppression=True`) helps under *relatively constant* background noise — a preprocessing normalization step before features. ([openWakeWord GitHub](https://github.com/dscripka/openWakeWord))
- **Custom "verifier" models = per-speaker + per-environment adaptation as a cheap second stage.** This is the key idea. A lightweight **logistic-regression** verifier runs *after* the main model and only when the main score clears a threshold (cascade gating). It's trained on as few as **3 positive wake-word clips from the target speaker + ~10s of that speaker's other speech + optional 5s environment audio**, using `StandardScaler` + `LogisticRegression`. The docs are explicit that **"examples should be recorded in conditions similar to the expected deployment scenario, including typical background noise"** and that it **"may require retraining if acoustic environments change significantly."** It improves the *practical* false-accept rate for a specific speaker/room without a heavier model. ([Custom Verifier Models — DeepWiki](https://deepwiki.com/dscripka/openWakeWord/3.4-custom-verifier-models), [custom_verifier_models.md](https://github.com/ykeselman/dscripka-openWakeWord/blob/main/docs/custom_verifier_models.md))

### Google Voice Match / GE2E (text-dependent, "OK Google"/"Hey Google")
- **Enrollment = average of multiple enrollment d-vectors**, not one sample: "the speaker model is given by the average over the d-vectors of the enrollment utterances." Multiple enrollment phrases → a centroid, which is more stable than any single vector. ([GE2E paper, arXiv 1710.10467](https://arxiv.org/pdf/1710.10467), [Google speaker-id pubs](https://google.github.io/speaker-id/publications/GE2E/))
- **The keyword constrains the acoustic problem.** They target "global-password" text-dependent SV keyed to the detected wake phrase, so verification always sees the *same phonetic content* — removing a huge source of variance that text-independent systems must absorb. ([End-to-End TD-SV, research.google 44681](https://research.google.com/pubs/archive/44681.pdf))
- **MultiReader domain adaptation** trains one model that stays robust across multiple keywords ("OK Google"/"Hey Google") and multiple dialects — condition coverage baked into training. ([GE2E paper](https://arxiv.org/pdf/1710.10467))
- **GE2E loss itself is a cohort/centroid-contrastive objective**: each utterance is pushed toward its own speaker centroid and away from *the most confusable other* centroids — the training-time analog of impostor-cohort normalization.

### Amazon Alexa (shared-device speaker ID)
- **A global embedding + global metric is documented to fail on shared devices** — it "cannot effectively distinguish speakers sharing a device." Their fix is a **household-adapted nonlinear mapping** into a low-dimensional space, optimized on that household's (pseudo-)labeled utterances, replacing the one-size-fits-all metric with a per-home one. Reported **EER reduction of 45–71% in simulated 2–7-speaker households and 49.2% on real internal data.** ([Amazon Science: Adapting embeddings to speaker subsets](https://www.amazon.science/publications/improving-speaker-identification-for-shared-devices-by-adapting-embeddings-to-speaker-subsets), [arXiv 2109.02576](https://arxiv.org/pdf/2109.02576))
- **The decision is relative within the household**, not an absolute cosine to one gallery — exactly the mechanism a single-gallery design lacks. The t-SNE analysis shows household-adapted embeddings form "more compact and uniformly distributed" clusters, i.e., the adaptation reshapes the space *per home* so a decision boundary generalizes.

---

## Part 2 — The cross-cutting mechanisms (and what the naive design lacks)

### 1. VAD gating — never score silence or non-speech
A separate speech/no-speech model (Silero is the on-device standard, processing 512-sample / 32ms chunks at 16kHz) must fire *simultaneously* for a detection to count. This kills the largest class of false accepts — impulsive/steady non-speech noise that a cosine scorer will happily map somewhere in embedding space. A fixed-threshold cosine has no notion of "was this even speech?" ([openWakeWord](https://github.com/dscripka/openWakeWord), [Silero VAD guide](https://aiadoptionagency.com/silero-vad-voice-activity-detection/))

### 2. Energy / SNR pre-gate + feature normalization — remove the condition before scoring
- **Energy/SNR pre-gate:** reject or flag frames below an SNR floor *before* embedding, because embeddings extracted from low-SNR far-field audio are unreliable and drag cosine below any fixed τ.
- **Peak/amplitude normalization** standardizes loudness (distance-invariance at the signal level).
- **CMN/CMVN:** local Cepstral Mean Normalization over a ~3s sliding window plus global CMVN over the utterance is the standard way to remove channel/convolutional-noise offsets before the embedding network — it directly cancels the slow spectral tilt that distance and mic changes introduce. ([Silero/feature-norm search corpus](https://arxiv.org/pdf/2002.06033))
The naive pipeline typically feeds raw features and inherits all channel bias.

### 3. Score normalization — the single biggest thing a fixed threshold lacks
This is the crux. **Z-Norm / T-Norm / S-Norm / AS-Norm** convert a raw cosine into a value whose scale is *stable across trials*, so **one threshold is valid across conditions**:
- **AS-Norm (adaptive S-norm):** for each trial, pick the **top-K most similar impostor cohort embeddings** to the current utterance, take the **mean and std of the target-vs-cohort scores**, and standardize the raw score by those statistics. If the environment shifts everyone's scores up (e.g., reverberant room inflating similarities), the cohort shifts too and the normalized score stays put — that's *why the threshold stops needing per-condition retuning*. In ECAPA-TDNN systems, cohort = speaker-wise averages of length-normalized training embeddings; cohort size ~1000 (VoxCeleb) or ~50 (robust cross-dataset). ([AS-Norm / TAS-Norm, arXiv 2504.04512](https://arxiv.org/abs/2504.04512))
- **Trainable AS-Norm (2025)** learns the impostor cohort, giving **4.11% relative EER and 10.62% relative minDCF** improvement on VoxCeleb1-O with ECAPA-TDNN, across languages. ([arXiv 2504.04512](https://arxiv.org/abs/2504.04512))
- A single fixed cosine threshold is essentially "no normalization" — the worst point on this spectrum.

### 4. Multi-condition enrollment + data augmentation — cover the variance you'll see
- **Augmentation at training time:** convolve clean speech with **room impulse responses (RIR)** for reverberation and add **MUSAN** noise/music/babble; this is the standard recipe that makes ECAPA/ResNet/TDNN embeddings far-field robust on short utterances. The model learns to project the *same speaker* to nearby points despite room/noise. ([Far-field short-utterance SV, arXiv 2002.06033](https://arxiv.org/pdf/2002.06033))
- **Multi-condition enrollment at deploy time:** Google averages multiple enrollment d-vectors; Eagle requires multiple utterances to reach 100%; openWakeWord verifiers want clips recorded *in the deployment room with its noise*. The takeaway: enroll from **several distances/rooms/sessions**, not one clean pass, so the gallery centroid sits in the middle of the real operating manifold.

### 5. Continual adaptation / quality-aware template update — the profile is not frozen
- Voices and rooms drift; production systems **update the enrolled template over time** to track "aging of the user's voice" and changing recording conditions, using Bayesian/incremental enrollment so a single initial enrollment suffices and re-enrollment isn't needed. ([Bayesian incremental enrollment, IEEE 859180](https://ieeexplore.ieee.org/document/859180))
- **Quality-aware / quality-gated updates:** only high-confidence, high-SNR, high-margin accepted utterances are folded back into the template; this prevents **drift and impostor poisoning** (a low-quality or borderline sample must never rewrite the gallery). ([Quality-Aware Template Update for Online SV, Uppsala diva2:2080552](https://uu.diva-portal.org/smash/get/diva2:2080552/FULLTEXT01.pdf))
- On-device feasibility is real: continual personalization with guards against catastrophic forgetting; one result recaptures **up to 14% of noise-degraded performance using ~100 labeled samples and <10 kB of read-write memory**. ([On-device domain-incremental KWS, arXiv 2601.16158](https://arxiv.org/pdf/2601.16158))

### 6. Household/cohort-relative decisions — compare, don't just threshold
Alexa's household mapping and GE2E's centroid contrast both make the decision **relative among the plausible speakers**, not an absolute distance to one vector. For a home assistant the right question is "which enrolled member, if any, and by how much margin over the runner-up?" — a **top-1-vs-top-2 margin** plus an open-set "none-of-them" reject, not a lone `cos > τ`. ([Amazon Science 2109.02576](https://arxiv.org/pdf/2109.02576))

---

## Part 3 — What a single-gallery + fixed-threshold design specifically lacks

| Missing mechanism | Consequence of not having it | Where production systems put it |
|---|---|---|
| VAD gate | Non-speech noise scored as a speaker | openWakeWord Silero gate |
| Energy/SNR pre-gate | Far-field low-SNR frames drag cosine below τ | Eagle quiet-enroll rule; SNR floors |
| CMVN / length-norm | Channel/mic tilt shifts every score | Standard ECAPA front-end |
| **Score normalization (AS-Norm)** | τ means different things per room → the core failure | AS-Norm on ECAPA cohorts |
| Multi-condition enrollment | Gallery centroid sits off the operating manifold | Google d-vector averaging; Eagle multi-utterance |
| Augmentation (RIR/MUSAN) | Embeddings not far-field/noise robust | Far-field SV training |
| Quality-gated template update | Voice/room drift → rising FRR over weeks | Quality-aware online update |
| Cohort/household-relative decision | Confusable housemates → false accepts | Alexa household mapping |
| Per-utterance enroll quality feedback | Bad audio silently poisons the gallery | Eagle Profiler feedback |

---

## Part 4 — Concrete takeaways for your on-device ECAPA system

Prioritized, all implementable locally:

1. **Add AS-Norm; keep an on-device impostor cohort.** Store ~50–200 length-normalized speaker-average embeddings (from a public set like VoxCeleb, shipped with the app — no PII). At runtime, per trial select top-K (~20–50) most similar cohort vectors, normalize the raw cosine by their mean/std. This is the highest-leverage change: it makes your fixed threshold *actually mean the same thing* near-field and far-field. ([2504.04512](https://arxiv.org/abs/2504.04512))
2. **Length-normalize embeddings and apply CMVN in the front-end.** L2-normalize every ECAPA embedding; run local CMN over a ~3s window + global CMVN on features. Cheap, removes channel bias.
3. **Two-stage cascade, wake→ID.** Run speaker ID only on wake-positive, VAD-positive, above-SNR-floor segments (mirror Porcupine→Eagle and the openWakeWord verifier cascade). Add a Silero VAD gate and an energy/SNR pre-gate so silence/noise never reaches ECAPA. ([openWakeWord](https://github.com/dscripka/openWakeWord))
4. **Multi-condition enrollment, centroid gallery.** Enroll each member from **several sessions/distances/rooms**; store the centroid of L2-normalized embeddings (Google-style), and optionally keep a few sub-centroids (near-field vs far-field) rather than one vector. Gate each enrollment utterance on VAD + SNR + "single-speaker" like Eagle's Profiler, and reject bad audio so it never enters the gallery. ([1710.10467](https://arxiv.org/pdf/1710.10467), [Eagle](https://github.com/Picovoice/eagle))
5. **Decide by margin + open-set reject, not one absolute threshold.** Compute normalized scores to *all* enrolled members; accept the top-1 only if it clears τ *and* beats the runner-up by a margin; otherwise "unknown." This is the household-relative logic that fixes confusable-housemate false accepts. ([2109.02576](https://arxiv.org/pdf/2109.02576))
6. **Quality-gated continual update.** After a high-margin, high-SNR accept, fold that embedding into the member's centroid with a small learning rate (EMA). Hard rules: never update on borderline or low-SNR frames, never on an open-set reject, cap update rate — this tracks voice/room drift while blocking drift/poisoning. Keep a frozen original centroid as a fallback. ([diva2:2080552](https://uu.diva-portal.org/smash/get/diva2:2080552/FULLTEXT01.pdf), [IEEE 859180](https://ieeexplore.ieee.org/document/859180))
7. **Optionally, a per-household lightweight adapter.** If housemates are confusable, learn a small nonlinear mapping / logistic layer on your few labeled household embeddings (Alexa-style, or openWakeWord-verifier-style logistic regression) — trainable on-device from tens of samples, and re-trainable when the environment changes materially. ([2109.02576](https://arxiv.org/pdf/2109.02576), [openWakeWord verifier](https://deepwiki.com/dscripka/openWakeWord/3.4-custom-verifier-models))
8. **Calibrate score→probability and expose an operating-point knob.** Fit a calibration (e.g., logistic on normalized scores) so your threshold corresponds to a target FAR/FRR, and ship it as a sensitivity setting on the ROC curve like Porcupine — let the product pick the miss/false-alarm trade rather than hardcoding τ. ([Porcupine FAQ](https://picovoice.ai/docs/faq/porcupine/))

**Ordering:** #1 (AS-Norm) + #2 (norm) + #3 (VAD/SNR gate) give the biggest robustness-per-effort and are the direct antidote to "single fixed threshold." #4–#6 make it durable over rooms and time. #7–#8 handle confusable households and productization.

---

## Sources
- [Picovoice Eagle — GitHub](https://github.com/Picovoice/eagle) · [Eagle Python API](https://picovoice.ai/docs/api/eagle-python/) · [Eagle Android API](https://picovoice.ai/docs/api/eagle-android/) · [Eagle product page](https://picovoice.ai/products/voice/speaker-recognition/)
- [Picovoice Porcupine — FAQ](https://picovoice.ai/docs/faq/porcupine/) · [Porcupine Web API](https://picovoice.ai/docs/api/porcupine-web/) · [Porcupine product page](https://picovoice.ai/products/voice/wake-word/) · [GitHub](https://github.com/Picovoice/porcupine)
- [openWakeWord — GitHub](https://github.com/dscripka/openWakeWord) · [Custom Verifier Models (DeepWiki)](https://deepwiki.com/dscripka/openWakeWord/3.4-custom-verifier-models) · [custom_verifier_models.md](https://github.com/ykeselman/dscripka-openWakeWord/blob/main/docs/custom_verifier_models.md)
- [Silero VAD guide](https://aiadoptionagency.com/silero-vad-voice-activity-detection/)
- [Trainable Adaptive Score Normalization (AS-Norm/TAS-Norm), arXiv 2504.04512](https://arxiv.org/abs/2504.04512)
- [ECAPA-TDNN, arXiv 2005.07143](https://arxiv.org/pdf/2005.07143)
- [Google GE2E Loss, arXiv 1710.10467](https://arxiv.org/pdf/1710.10467) · [End-to-End TD-SV (research.google 44681)](https://research.google.com/pubs/archive/44681.pdf) · [speaker-id pubs](https://google.github.io/speaker-id/publications/GE2E/)
- [Amazon Science — Adapting embeddings to speaker subsets](https://www.amazon.science/publications/improving-speaker-identification-for-shared-devices-by-adapting-embeddings-to-speaker-subsets) · [arXiv 2109.02576](https://arxiv.org/pdf/2109.02576)
- [Deep Speaker Embeddings for Far-Field SR on Short Utterances, arXiv 2002.06033](https://arxiv.org/pdf/2002.06033)
- [Quality-Aware Template Update for Online SV (Uppsala, diva2:2080552)](https://uu.diva-portal.org/smash/get/diva2:2080552/FULLTEXT01.pdf) · [Bayesian incremental enrollment, IEEE 859180](https://ieeexplore.ieee.org/document/859180) · [On-device domain-incremental KWS, arXiv 2601.16158](https://arxiv.org/pdf/2601.16158)