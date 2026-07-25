#import "WebRTCAEC.h"
#include "webrtc/api/audio/audio_processing.h"
#include <vector>
using namespace webrtc;

@implementation WebRTCAEC {
    rtc::scoped_refptr<AudioProcessing> _apm;
    StreamConfig _cfg;
    int _frame;
    std::vector<int16_t> _revScratch;
}

- (instancetype)initWithSampleRate:(int)sampleRate {
    if (self = [super init]) {
        _frame = sampleRate / 100;              // 10 ms
        _apm = AudioProcessingBuilder().Create();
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
