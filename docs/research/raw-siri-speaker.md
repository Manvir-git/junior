# How Apple "Hey Siri" / Siri Speaker Recognition Actually Works

*Researched from Apple's primary Machine Learning Research articles. This is a mechanism-level brief for rebuilding a failing speaker gate.*

**Primary sources**
- Personalized Hey Siri — https://machinelearning.apple.com/research/personalized-hey-siri
- Hey Siri: An On-device DNN-powered Voice Trigger — https://machinelearning.apple.com/research/hey-siri
- Voice Trigger System for Siri — https://machinelearning.apple.com/research/voice-trigger
- Multi-Task Learning for Speaker Verification and Voice Trigger Detection — https://machinelearning.apple.com/research/multi-task-learning-speaker-verification
- Hybrid Transformer and CTC Networks for Hardware-Efficient Voice Triggering — https://machinelearning.apple.com/research/hybrid-transformer-and-ctc-networks

> One data-quality note up front: a machine summary of the *Voice Trigger System* page returned a spurious enrollment phrase list ("Siri, how's the weather?", "Siri, set a timer…"). That is not the canonical set. The authoritative enrollment phrases are the five in *Personalized Hey Siri*, quoted verbatim below. The exact sentences have also shifted across iOS releases, but the structure (a few bare "Hey Siri" plus one or two full commands) is stable.

---

## 1. Text-dependent vs. text-independent — and why text-dependent wins with few samples

**Siri's wake-word speaker gate is text-dependent speaker recognition (SR).** Apple states it directly: *"SR performed using a phrase known a priori, such as 'Hey Siri,' is often referred to as text-dependent SR."* The system only ever has to decide *"is this the enrolled user saying the fixed trigger phrase?"* — not *"is this the enrolled user saying anything at all?"* (text-independent).

**The distinction:**
- **Text-dependent:** enrollment and test contain the *same lexical content* (the same phones, in the same order, with the same coarticulation and roughly the same duration). Historically solved with speech **supervectors**; Apple notes *"i-vectors achieved major success on the text-independent problem… [we] found speech supervectors to be similarly effective in [the] text-dependent scenario."*
- **Text-independent:** enrollment and test contain *arbitrary, different* words. This is the harder problem that i-vectors / x-vectors / PLDA were built for, and it needs much longer audio and heavy score normalization to work.

**Why text-dependent is dramatically more robust with only ~5 samples — the variance argument:**

A verification score is trying to isolate *speaker identity* from everything else. The total variance in the comparison decomposes into:

```
score variance = speaker variance  (what you WANT to measure)
               + phonetic/lexical variance   (which words were said)
               + duration variance            (how long the utterance is)
               + channel/level variance        (mic, distance, gain, noise, room)
```

When the phrase is **fixed**, the phonetic term and the duration term are held nearly constant between enrollment and test. The comparison becomes *apples-to-apples*: the same phones aligned to the same HMM states. Almost all of the residual variance you observe *is* speaker + channel — exactly the axis you're deciding on. Because within-speaker variance is small and structured, a handful of enrollment vectors is enough to characterize the speaker's region of the embedding space and place a stable threshold.

When the phrase is **arbitrary** (text-independent), the phonetic and duration terms explode. Now the same speaker produces wildly different embeddings depending on what they said, so within-speaker variance balloons, the genuine and impostor score distributions overlap, and 5 samples cannot pin down the speaker manifold. That is why text-independent systems need long utterances, hundreds of speakers' worth of back-end training (PLDA), and per-trial score normalization.

---

## 2. Enrollment — count, procedure, and what is computed

**Count and procedure (explicit enrollment):** During guided setup the user *"says five phrases that each begin with 'Hey Siri,'"* captured close-mic in quiet, controlled conditions. The canonical five from *Personalized Hey Siri*:

1. "Hey Siri"
2. "Hey Siri"
3. "Hey Siri"
4. "Hey Siri, how is the weather today?"
5. "Hey Siri, it's me."

Apple's rationale: the mix of bare triggers and full commands *"helps to inform users of the different ways in which this feature can be utilized"* and lets every user *"begin using this feature at a controlled and manageable FA [false-accept] rate."* The raw audio waveforms are stored on-device (used later for over-the-air model retraining).

**Implicit enrollment (this is the part most re-implementations miss):** After setup, the system keeps *"add[ing] the latest accepted speaker vector to the user profile until it contains 40"* utterances, drawn from real-world successful triggers. So the gallery grows 5 → 40, and the added 35 are captured in the wild — different rooms, distances, and noise floors than the pristine setup.

**What is computed per utterance (the embedding pipeline):**

1. **Frontend / fixed-length speech vector.** The trigger detector's HMM alignment gives *timing information* used to collapse variable-length audio into a fixed-length **supervector** by averaging the acoustic frames within each phonetic HMM state (the *state-segment means*). Early version: concatenated state means → **28 × 13 = 364 dims**. Improved version: MFCCs raised 13 → 26 and the first 11 silence-modeling HMM states dropped → **26 × 17 = 442 dims**. Critically, this supervector encodes *phonetic content, recording environment, and speaker identity together* — it is inherently **phonetically aligned**.
2. **Speaker transform (DNN).** A discriminatively trained DNN maps the supervector into a **speaker embedding** in a "speaker space" where *"patterns from the same speaker tend to be close, whereas patterns from different speakers tend to be further apart."* Best config reported: **4 hidden layers × 256 neurons, sigmoid (4×256S), then a 100-neuron linear bottleneck** (softmax head removed at inference). Trained on **~16,000 users × ~150 utterances**, **8-bit quantized** for on-device use. This DNN replaced the earlier linear supervector transform; it is what pushes environment/channel factors out and pulls speaker factors forward.
3. **Profile = a gallery of vectors**, not a single centroid: up to 40 speaker vectors plus their waveforms.

**Scoring (verbatim mechanism):** *"Extract a corresponding speaker vector for every incoming test utterance and compute its cosine score (i.e., a length-normalized dot product) against each of the speaker vectors currently in the profile. If the average of these scores is greater than a pre-determined threshold (λ), then the device wakes up."*

Reported performance for the improved DNN: **EER 4.3%**; end-to-end **~1 false accept/month, 5.2% false reject, 3.2% impostor accept.**

---

## 3. How it stays robust as conditions change with only ~5 samples

Apple stacks *five* distinct mechanisms; the gate does not rely on the initial 5 clean samples alone.

1. **Online / continuous (implicit) enrollment — the gallery tracks the user's real acoustic life.** Growing the profile to 40 with *accepted real-world* triggers means the gallery accumulates the user's voice in the kitchen, the car, across the room, at different SNRs. Verification is *max/average over the gallery*, so once a "living-room at 3 m" vector is in the profile, future living-room triggers match a near-neighbor rather than the pristine setup vector. This is the single biggest robustness lever and it is why the 5-sample cold start is acceptable.

2. **Multi-style training of the embedding extractor.** *"A subset of the training data is augmented with different types of noise and reverberation,"* so the DNN/LSTM learns an embedding that is *invariant* to channel/room rather than encoding it. Robustness is baked into the extractor, not learned per-user.

3. **Phonetically-aware embeddings + phonetic normalization.** The supervector is built from **HMM state-segment means** — every embedding is computed over the *same phonetic states in the same order*. This is an explicit form of phonetic normalization: it removes "which sound" as a nuisance variable so the residual is speaker+channel. Later work makes this a formal **multi-task** design: a shared network with a **phonetic CTC branch** (transcription) trained jointly with a **speaker branch**, so the speaker embedding is conditioned on / factored against phonetic content (see *Multi-Task Learning for Speaker Verification and Voice Trigger Detection*).

4. **Length normalization via cosine.** Scoring is a *length-normalized* dot product, which removes utterance-level gain/loudness and vector-magnitude effects (distance-to-mic manifests partly as level).

5. **Variable-length summarization + curriculum learning (later systems).** Apple moved from the fixed supervector to an **LSTM/RNN** speaker-embedding extractor trained with **curriculum learning**, giving *"a single speaker embedding extractor that provides robust embeddings given audio containing: the trigger phrase … and both the trigger phrase and the subsequent utterance."* Training across **all languages and locales** improved accuracy everywhere. A SphereFace2-inspired **binary-classification loss** was added so the *training objective matches the verification-at-inference objective*.

Apple is candid about the residual: *"performance in reverberant (large room) and noisy (car, wind) environments still remain more challenging."* The mitigations above narrow but do not close that gap.

---

## 4. Why verifying an ARBITRARY command (text-independent, fixed-threshold cosine-to-gallery) FAILS where Siri's fixed phrase succeeds

This is precisely the failure mode of a naive "embed the whole command, cosine it to a Hey-Siri gallery, compare to a fixed threshold" gate. It breaks for four compounding reasons:

**(a) Phonetic mismatch destroys the apples-to-apples property.** The gallery vectors encode "Hey Siri" phonetics (and Apple's supervector is *literally aligned to the Hey-Siri HMM states*). An arbitrary command — *"play some jazz and text mom I'm late"* — has entirely different phones, so a large chunk of the cosine score now reflects *lexical difference*, not speaker difference. Genuine-user scores drop toward the impostor range. The fixed threshold that was calibrated on matched phonetics is now measuring the wrong thing.

**(b) Duration / segment-count variance.** Enrollment triggers are ~0.5–1.5 s of a known phrase; commands are 1–10+ s of unknown length. Fixed-length pooling over wildly different durations yields embeddings whose reliability and even whose *norm/geometry* vary with length. The genuine score distribution smears out, so no single threshold separates genuine from impostor.

**(c) Level / channel variance is no longer normalized against a matched reference.** In the fixed-phrase case, both sides are the same phrase so channel effects partly cancel. With arbitrary content, channel and phonetic effects entangle, and cosine's length-normalization only removes gross gain — not the content-dependent spectral tilt.

**(d) A single fixed threshold cannot hold because the score distribution is content-conditional.** In text-independent verification the genuine/impostor score distributions *shift with what was said and how long*. A threshold tuned on one command is wrong for the next. This is exactly why real text-independent systems never use a bare fixed cosine threshold — they add **score normalization** (z-norm / t-norm / **AS-norm** against an impostor cohort), a **PLDA back-end**, and **per-trial calibration**, and they require **much longer audio and far more varied enrollment**.

Siri sidesteps *all four* by (i) fixing the phrase (kills a, b, c), (ii) aligning embeddings to shared phonetic states, (iii) averaging over a 40-vector gallery grown from real usage, and (iv) training the extractor multi-style + multi-task so the embedding is channel- and phonetic-normalized. Take away the fixed phrase and you inherit the full text-independent problem while keeping a text-dependent-sized gallery and a fixed threshold — which is why such a gate fails.

---

## Practical prescriptions for the failing speaker gate

**If the gate can be phrase-gated (strongly recommended):**
- Verify only on a **fixed wake phrase**, not on the arbitrary command. Match enrollment and test content.
- **Grow the gallery online:** seed with ~5 clean enrollments, then append accepted real-world vectors up to a cap (Apple: 40). This is the highest-ROI fix and directly buys room/distance/noise robustness.
- **Score = average (or top-k mean) of cosine against every gallery vector**, length-normalized, vs. a calibrated threshold. Don't compare to a single centroid.
- Train/choose an extractor with **multi-style augmentation** (noise + reverberation) so channel is normalized in the embedding, not per-user.
- Prefer **phonetically-aware / content-matched** comparison (align to the phrase) over whole-utterance pooling.

**If you truly must verify arbitrary commands (text-independent):**
- Use a real **text-independent embedding** (x-vector / **ECAPA-TDNN**) with a **PLDA or cosine + AS-norm** back-end — a raw cosine-to-gallery fixed threshold is not viable.
- **Gate on duration:** reject/deweight utterances below ~2–3 s of speech; short embeddings are unreliable.
- **Normalize scores per trial** against an impostor cohort (AS-norm) and **calibrate** to a target operating point (log-likelihood-ratio + a bias), because raw scores drift with content and length.
- **Enroll far more, and varied:** cover multiple sessions/rooms/distances; keep adapting online from accepted audio.
- Consider Apple's **two-stage** shape: make a fast provisional decision from the phrase alone, then a more reliable decision once the phrase **plus** command context is available — *"our models are able to quickly decide whether or not the device should continue listening, given just the audio from the trigger phrase… [then] make a more reliable and accurate decision"* with more context.

**Cross-cutting:** never ship a single global fixed cosine threshold. Calibrate, normalize, average over a gallery, and let the gallery adapt.

---

## Sources
- [Personalized Hey Siri — Apple ML Research](https://machinelearning.apple.com/research/personalized-hey-siri)
- [Hey Siri: An On-device DNN-powered Voice Trigger — Apple ML Research](https://machinelearning.apple.com/research/hey-siri)
- [Voice Trigger System for Siri — Apple ML Research](https://machinelearning.apple.com/research/voice-trigger)
- [Multi-Task Learning for Speaker Verification and Voice Trigger Detection — Apple ML Research](https://machinelearning.apple.com/research/multi-task-learning-speaker-verification)
- [Hybrid Transformer and CTC Networks for Hardware Efficient Voice Triggering — Apple ML Research](https://machinelearning.apple.com/research/hybrid-transformer-and-ctc-networks)
- [Multi-Task Learning for Voice Trigger Detection — Apple ML Research](https://machinelearning.apple.com/research/multi-task-learning-voice-trigger-detection)