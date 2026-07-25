#import "WebRTCAEC.h"
#include "webrtc/api/audio/audio_processing.h"
#include "webrtc/api/audio/echo_canceller3_config.h"
#include "webrtc/api/audio/echo_control.h"
#include "webrtc/modules/audio_processing/aec3/echo_canceller3.h"
#include <vector>
#include <memory>
using namespace webrtc;

// AGGRESSIVE AEC3 (2026-07-25) — "make the system like Apple's: proper isolation, no duck".
// Default AEC3 tuning is POLITE: it preserves doubletalk transparency and leaves a residual you can
// hear — and the wake model recognizes the word's SHAPE in that residual (fired 1.00 on the show).
// Apple's VPIO nukes the residual entirely. This config does the same on the suppressor side:
// residual echo → silence, so no shape survives for the wake model or SFSpeech to match.
static EchoCanceller3Config AggressiveAec3Config() {
    EchoCanceller3Config c;
    // MODERATE+ tuning (2026-07-25 recalibration). The zero-transparency version crushed EVERYTHING at
    // loud music (mic −25 → cleaned −93 dB constantly): with enr_transparent=0, NO energy ever counts
    // as nearend under a loud reference, so Manvir's own voice was suppressed to silence — wake conf
    // dropped 0.99→0.8x, SFSpeech got nothing ("junior could not hear me"), voiceprint had nothing to
    // fingerprint (sim 0.00). These knees sit between WebRTC defaults (.3/.4) and full-kill (0/.1):
    // strong echo suppression, but a real close-mic voice stays audible.
    c.suppressor.normal_tuning.mask_lf.enr_transparent = 0.15f;
    c.suppressor.normal_tuning.mask_lf.enr_suppress   = 0.30f;
    c.suppressor.normal_tuning.mask_hf.enr_transparent = 0.04f;
    c.suppressor.normal_tuning.mask_hf.enr_suppress   = 0.08f;
    // Dominant-nearend detection stays at WebRTC defaults — my overrides made "the user is talking"
    // nearly impossible to enter under loud music.
    c.echo_removal_control.has_clock_drift = false;
    return c;
}

// Minimal factory: injects EchoCanceller3 with the aggressive config into the APM pipeline.
class AggressiveAec3Factory : public EchoControlFactory {
public:
    std::unique_ptr<EchoControl> Create(int sample_rate_hz, int num_render_channels,
                                        int num_capture_channels) override {
        return std::unique_ptr<EchoControl>(new EchoCanceller3(
            AggressiveAec3Config(), std::nullopt, sample_rate_hz,
            (size_t)num_render_channels, (size_t)num_capture_channels));
    }
};

@implementation WebRTCAEC {
    rtc::scoped_refptr<AudioProcessing> _apm;
    StreamConfig _cfg;
    int _frame;
    std::vector<int16_t> _revScratch;
}

- (instancetype)initWithSampleRate:(int)sampleRate {
    if (self = [super init]) {
        _frame = sampleRate / 100;              // 10 ms
        _apm = AudioProcessingBuilder()
                   .SetEchoControlFactory(std::make_unique<AggressiveAec3Factory>())
                   .Create();
        AudioProcessing::Config cfg;
        cfg.echo_canceller.enabled = true;
        cfg.echo_canceller.mobile_mode = false;  // AEC3 (full desktop canceller)
        // NS level tunable at runtime (no rebuild): `defaults write com.manvir.JuniorEar juniorEarNS -int N`
        // 0=low 1=moderate 2=high(default). High = steadiest cancellation (fewest show leaks); dial DOWN
        // if it ever seems to swallow your voice. NS targets stationary noise, so speech survives all levels.
        NSInteger nsLevel = [[NSUserDefaults standardUserDefaults] objectForKey:@"juniorEarNS"] ? [[NSUserDefaults standardUserDefaults] integerForKey:@"juniorEarNS"] : 2;
        cfg.noise_suppression.enabled = true;
        cfg.noise_suppression.level = nsLevel <= 0 ? AudioProcessing::Config::NoiseSuppression::kLow
                                     : nsLevel == 1 ? AudioProcessing::Config::NoiseSuppression::kModerate
                                                    : AudioProcessing::Config::NoiseSuppression::kHigh;
        cfg.high_pass_filter.enabled = true;
        cfg.gain_controller1.enabled = false;    // don't auto-gain the mic (keeps the wake model stable)
        _apm->ApplyConfig(cfg);
        _cfg = StreamConfig(sampleRate, 1);
        _revScratch.resize(_frame);
    }
    return self;
}

- (int)frameSize { return _frame; }

// Called from the TAP's IOProc thread (render cadence) — APM locks internally; render + capture from
// two threads is the designed WebRTC usage, and feeding at true render cadence is what lets AEC3's
// delay estimator lock (the old mic-thread FIFO pull jittered it → cancellation bounced 1–50 dB).
- (void)processReverse:(const int16_t *)ref count:(int)count {
    if (count != _frame) return;
    memcpy(_revScratch.data(), ref, count * sizeof(int16_t));
    _apm->ProcessReverseStream(_revScratch.data(), _cfg, _cfg, _revScratch.data());
}

- (void)processMic:(int16_t *)mic count:(int)count delayMs:(int)delayMs {
    if (count != _frame) return;
    _apm->set_stream_delay_ms(delayMs);
    _apm->ProcessStream(mic, _cfg, _cfg, mic);   // in place → cleaned
}
@end
