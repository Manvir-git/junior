// WebRTCAEC — Obj-C facade over WebRTC's AudioProcessingModule (AEC3), the production echo canceller
// (Zoom/Chrome/Meet). Header is pure Obj-C so Swift can import it; the C++ lives in the .mm.
#import <Foundation/Foundation.h>
NS_ASSUME_NONNULL_BEGIN
@interface WebRTCAEC : NSObject
- (instancetype)initWithSampleRate:(int)sampleRate;
@property (nonatomic, readonly) int frameSize;              // samples per 10 ms frame (sr/100)
- (void)processReverse:(const int16_t *)ref count:(int)count;               // far-end reference frame
- (void)processMic:(int16_t *)mic count:(int)count delayMs:(int)delayMs;    // near-end mic → cleaned in place
@end
NS_ASSUME_NONNULL_END
