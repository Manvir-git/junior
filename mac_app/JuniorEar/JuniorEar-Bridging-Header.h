// Bridge speexdsp's echo canceller into Swift — our own AEC (subtract the Mac's audio from the mic
// so it hears you clearly at 100% volume, no ducking).
#import <speex/speex_echo.h>
#import <speex/speex_preprocess.h>
#import "WebRTCAEC.h"
