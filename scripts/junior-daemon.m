// junior-daemon.m — Junior LaunchDaemon for jailbroken iPhone (Dopamine)
// MRMediaRemote for media control.
// Plain POSIX socket HTTP polling — no frameworks, no GCD, no NSRunLoop.
// Just a while(sleep(2)) loop that every iOS jailbreak daemon can run.

#import <Foundation/Foundation.h>
#import <AudioToolbox/AudioToolbox.h>
#import <AVFAudio/AVFAudio.h>
#include <dlfcn.h>
#include <unistd.h>
#include <signal.h>
#include <spawn.h>
#include <sys/socket.h>
#include <netinet/in.h>
#include <arpa/inet.h>
#include <netdb.h>
#include <sys/stat.h>

extern char **environ;

// ── MRMediaRemote ────────────────────────────────────────────────────────────
typedef Boolean (*MRSendCmdFn)(NSInteger cmd, NSDictionary *_Nullable opts);
static MRSendCmdFn gSendCommand = NULL;
typedef NS_ENUM(NSInteger, MRCmd) {
    MRCmdPlay=0, MRCmdPause=1, MRCmdToggle=2, MRCmdStop=3, MRCmdNext=4, MRCmdPrev=5
};
static void mediaCtrl(MRCmd cmd) {
    if (gSendCommand) gSendCommand((NSInteger)cmd, nil);
    else NSLog(@"[daemon] MRMediaRemote unavailable");
}

// ── Config ───────────────────────────────────────────────────────────────────
static NSString *gMacURL    = nil;
static NSString *gToken     = nil;
static NSString *gDeviceId  = nil;
static NSString *gJBRoot    = nil;
static NSString *gCurlPath  = nil;

// Derive jbroot from binary path (argv[0])
static NSString *jbrootFromArgv(const char *argv0) {
    NSString *p = @(argv0 ?: "");
    for (NSString *c in [p pathComponents]) {
        if ([c hasPrefix:@".jbroot-"]) {
            NSRange r = [p rangeOfString:c];
            return [p substringToIndex:r.location + r.length];
        }
    }
    return @"";
}

// ── HTTP via curl subprocess (pipe capture) ─────────────────────────────────
static NSData *httpGET(NSString *url) {
    const char *curlPath = [gCurlPath fileSystemRepresentation];
    NSString *authHdr    = [NSString stringWithFormat:@"Authorization: Bearer %@", gToken];
    const char *auth     = [authHdr UTF8String];
    const char *urlStr   = [url UTF8String];

    int pipefd[2];
    if (pipe(pipefd) != 0) return nil;

    posix_spawn_file_actions_t fa;
    posix_spawn_file_actions_init(&fa);
    posix_spawn_file_actions_adddup2(&fa, pipefd[1], STDOUT_FILENO);
    posix_spawn_file_actions_addclose(&fa, pipefd[0]);

    char *const args[] = {
        (char *)"curl", (char *)"-s", (char *)"-m", (char *)"5",
        (char *)"-H",   (char *)auth,
        (char *)urlStr, NULL
    };

    pid_t pid;
    int err = posix_spawn(&pid, curlPath, &fa, NULL, args, environ);
    posix_spawn_file_actions_destroy(&fa);
    close(pipefd[1]);

    if (err != 0) {
        NSLog(@"[daemon] spawn err %d (%s)", err, strerror(err));
        close(pipefd[0]);
        return nil;
    }

    NSMutableData *data = [NSMutableData data];
    char buf[4096]; ssize_t n;
    while ((n = read(pipefd[0], buf, sizeof(buf))) > 0)
        [data appendBytes:buf length:(NSUInteger)n];
    close(pipefd[0]);

    int st = 0; waitpid(pid, &st, 0);
    if (!WIFEXITED(st) || WEXITSTATUS(st) != 0) {
        NSLog(@"[daemon] curl exit %d", WIFEXITED(st)?WEXITSTATUS(st):-1);
        return nil;
    }
    return data.length ? data : nil;
}

static void httpPOST(NSString *url, NSDictionary *body) {
    NSData *bodyData  = [NSJSONSerialization dataWithJSONObject:body options:0 error:nil];
    NSString *bodyStr = [[NSString alloc] initWithData:bodyData encoding:NSUTF8StringEncoding];
    const char *curlPath = [gCurlPath fileSystemRepresentation];
    NSString *authHdr    = [NSString stringWithFormat:@"Authorization: Bearer %@", gToken];
    const char *auth     = [authHdr UTF8String];
    const char *urlStr   = [url UTF8String];
    const char *bodyC    = [bodyStr UTF8String];

    int pipefd[2]; pipe(pipefd);
    posix_spawn_file_actions_t fa;
    posix_spawn_file_actions_init(&fa);
    posix_spawn_file_actions_adddup2(&fa, pipefd[1], STDOUT_FILENO);
    posix_spawn_file_actions_addclose(&fa, pipefd[0]);

    char *const args[] = {
        (char *)"curl", (char *)"-s", (char *)"-m", (char *)"5",
        (char *)"-X", (char *)"POST",
        (char *)"-H", (char *)auth,
        (char *)"-H", (char *)"Content-Type: application/json",
        (char *)"-d", (char *)bodyC,
        (char *)urlStr, NULL
    };

    pid_t pid;
    posix_spawn_file_actions_destroy(&fa);
    if (posix_spawn(&pid, curlPath, &fa, NULL, args, environ) == 0) {
        close(pipefd[1]); close(pipefd[0]);
        waitpid(pid, NULL, 0);
    } else {
        close(pipefd[1]); close(pipefd[0]);
    }
}

// ── Command handler ──────────────────────────────────────────────────────────
static void wakeApp(void) {
    NSString *uiopen = [gJBRoot stringByAppendingPathComponent:@"usr/bin/uiopen"];
    char *const args[] = {(char *)"uiopen", (char *)"juniorphone://wakeup", NULL};
    pid_t pid;
    posix_spawn(&pid, [uiopen fileSystemRepresentation], NULL, NULL, args, environ);
    waitpid(pid, NULL, 0);
}

static void handleCommand(NSDictionary *cmd) {
    NSString *action = cmd[@"action"] ?: @"";
    NSString *cmdId  = cmd[@"id"]     ?: @"";
    NSString *query  = cmd[@"query"]  ?: @"";
    NSLog(@"[daemon] → %@%@", action, query.length ? [NSString stringWithFormat:@" (%@)", query] : @"");

    BOOL handled = YES;
    if      ([action isEqualToString:@"next"])  mediaCtrl(MRCmdNext);
    else if ([action isEqualToString:@"prev"])  mediaCtrl(MRCmdPrev);
    else if ([action isEqualToString:@"pause"]) mediaCtrl(MRCmdPause);
    else if ([action isEqualToString:@"stop"])  mediaCtrl(MRCmdStop);
    else if ([action isEqualToString:@"play"] && query.length == 0) mediaCtrl(MRCmdPlay);
    else { handled = NO; NSLog(@"[daemon] complex → waking app"); wakeApp(); }

    if (handled) {
        NSString *ackURL = [NSString stringWithFormat:@"%@/device/commands/ack", gMacURL];
        httpPOST(ackURL, @{@"deviceId": gDeviceId, @"commandId": cmdId, @"result": @"ok"});
    }
}

// ── Poll ─────────────────────────────────────────────────────────────────────
static void poll_once(void) {
    NSString *url = [NSString stringWithFormat:@"%@/device/commands?deviceId=%@",
                     gMacURL, gDeviceId];
    NSData *data = httpGET(url);
    if (!data) { NSLog(@"[daemon] poll: no response"); return; }

    NSDictionary *json = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
    NSArray *commands = json[@"commands"];
    if (commands.count) NSLog(@"[daemon] %lu cmd(s)", (unsigned long)commands.count);
    for (NSDictionary *cmd in commands) handleCommand(cmd);
}

// ── Volume-button trigger via IOKit HID (works even when locked/app-closed) ───
typedef struct __IOHIDEvent *IOHIDEventRef;
typedef struct __IOHIDEventSystemClient *IOHIDEventSystemClientRef;
extern IOHIDEventSystemClientRef IOHIDEventSystemClientCreate(CFAllocatorRef allocator);
extern void IOHIDEventSystemClientSetMatching(IOHIDEventSystemClientRef client, CFDictionaryRef matches);
extern void IOHIDEventSystemClientScheduleWithRunLoop(IOHIDEventSystemClientRef client, CFRunLoopRef rl, CFStringRef mode);
typedef void (*IOHIDEventCallback)(void *target, void *refcon, void *sender, IOHIDEventRef event);
extern void IOHIDEventSystemClientRegisterEventCallback(IOHIDEventSystemClientRef client, IOHIDEventCallback cb, void *target, void *refcon);
extern uint32_t IOHIDEventGetType(IOHIDEventRef event);
extern CFIndex IOHIDEventGetIntegerValue(IOHIDEventRef event, uint32_t field);

#define kHIDEvtKeyboard      3
#define kHIDPageConsumer     0x0C
#define kHIDUsageVolUp       0xE9
#define kHIDUsageVolDown     0xEA
#define kFieldKbdUsagePage   (kHIDEvtKeyboard << 16)
#define kFieldKbdUsage       ((kHIDEvtKeyboard << 16) | 1)
#define kFieldKbdDown        ((kHIDEvtKeyboard << 16) | 2)

static double gLastVolDown = 0;
static BOOL    gRecording   = NO;

// ── Mic capture (CoreAudio AudioQueue → WAV) ─────────────────────────────────
typedef struct { AudioFileID file; SInt64 packets; BOOL running; } RecState;

static void inputCb(void *ud, AudioQueueRef q, AudioQueueBufferRef buf,
                    const AudioTimeStamp *ts, UInt32 nPackets,
                    const AudioStreamPacketDescription *pd) {
    RecState *st = (RecState *)ud;
    if (nPackets > 0 && st->file) {
        UInt32 n = nPackets;
        AudioFileWritePackets(st->file, false, buf->mAudioDataByteSize, pd, st->packets, &n, buf->mAudioData);
        st->packets += n;
    }
    if (st->running) AudioQueueEnqueueBuffer(q, buf, 0, NULL);
}

static NSString *recordMic(int seconds) {
    // A daemon has no UIApplication audio session by default — set one so the mic is live
    // (also what lets capture work while the screen is locked).
    @try {
        AVAudioSession *s = [AVAudioSession sharedInstance];
        [s setCategory:AVAudioSessionCategoryPlayAndRecord
           withOptions:AVAudioSessionCategoryOptionMixWithOthers | AVAudioSessionCategoryOptionDefaultToSpeaker
                 error:nil];
        [s setActive:YES error:nil];
    } @catch (__unused NSException *e) {}

    AudioStreamBasicDescription fmt = {0};
    fmt.mSampleRate = 16000.0; fmt.mFormatID = kAudioFormatLinearPCM;
    fmt.mFormatFlags = kLinearPCMFormatFlagIsSignedInteger | kLinearPCMFormatFlagIsPacked;
    fmt.mFramesPerPacket = 1; fmt.mChannelsPerFrame = 1; fmt.mBitsPerChannel = 16;
    fmt.mBytesPerFrame = 2; fmt.mBytesPerPacket = 2;

    RecState st = {0}; st.running = YES;
    NSString *path = [NSString stringWithFormat:@"/tmp/junior_ptt_%ld.wav", (long)time(NULL)];
    CFURLRef url = CFURLCreateWithFileSystemPath(NULL, (__bridge CFStringRef)path, kCFURLPOSIXPathStyle, false);
    OSStatus s = AudioFileCreateWithURL(url, kAudioFileWAVEType, &fmt, kAudioFileFlags_EraseFile, &st.file);
    CFRelease(url);
    if (s != noErr) { NSLog(@"[daemon] AudioFileCreate err %d", (int)s); return nil; }

    AudioQueueRef q = NULL;
    s = AudioQueueNewInput(&fmt, inputCb, &st, NULL, NULL, 0, &q);   // NULL runloop → internal thread
    if (s != noErr) { NSLog(@"[daemon] AudioQueueNewInput err %d", (int)s); AudioFileClose(st.file); return nil; }
    for (int i = 0; i < 3; i++) { AudioQueueBufferRef b; AudioQueueAllocateBuffer(q, 3200, &b); AudioQueueEnqueueBuffer(q, b, 0, NULL); }
    s = AudioQueueStart(q, NULL);
    if (s != noErr) { NSLog(@"[daemon] AudioQueueStart err %d", (int)s); AudioQueueDispose(q, true); AudioFileClose(st.file); return nil; }

    NSLog(@"[daemon] 🎤 recording %ds…", seconds);
    sleep(seconds);                          // callback fills on internal thread
    st.running = NO;
    AudioQueueStop(q, true);
    AudioQueueDispose(q, true);
    AudioFileClose(st.file);
    NSLog(@"[daemon] recorded %lld packets → %@", st.packets, path);
    return st.packets > 100 ? path : nil;    // <100 packets ≈ silence/failure
}

static void postAudio(NSString *path) {
    NSString *url  = [NSString stringWithFormat:@"%@/voice", gMacURL];
    NSString *auth = [NSString stringWithFormat:@"Authorization: Bearer %@", gToken];
    NSString *fAud = [NSString stringWithFormat:@"audio=@%@;type=audio/wav", path];
    NSString *fDev = [NSString stringWithFormat:@"sourceDevice=%@", gDeviceId];
    char *const args[] = { (char *)"curl", (char *)"-s", (char *)"-m", (char *)"30",
        (char *)"-w", (char *)"\n[http %{http_code}]",
        (char *)"-X", (char *)"POST", (char *)"-H", (char *)[auth UTF8String],
        (char *)"-F", (char *)[fAud UTF8String], (char *)"-F", (char *)[fDev UTF8String],
        (char *)[url UTF8String], NULL };
    int pipefd[2]; pipe(pipefd);
    posix_spawn_file_actions_t fa; posix_spawn_file_actions_init(&fa);
    posix_spawn_file_actions_adddup2(&fa, pipefd[1], STDOUT_FILENO);
    posix_spawn_file_actions_addclose(&fa, pipefd[0]);
    pid_t pid;
    if (posix_spawn(&pid, [gCurlPath fileSystemRepresentation], &fa, NULL, args, environ) == 0) {
        close(pipefd[1]);
        NSMutableData *out = [NSMutableData data]; char b[2048]; ssize_t n;
        while ((n = read(pipefd[0], b, sizeof(b))) > 0) [out appendBytes:b length:(NSUInteger)n];
        close(pipefd[0]); waitpid(pid, NULL, 0);
        NSString *resp = [[NSString alloc] initWithData:out encoding:NSUTF8StringEncoding] ?: @"";
        NSLog(@"[daemon] ↑ /voice resp: %@", resp.length > 300 ? [resp substringToIndex:300] : resp);
    } else { close(pipefd[0]); close(pipefd[1]); NSLog(@"[daemon] postAudio spawn failed"); }
    posix_spawn_file_actions_destroy(&fa);
    unlink([path fileSystemRepresentation]);
}

// Locate the app-group shared container (the app drops junior.marker there on launch).
static NSString *gAppGroupDir = nil;
static NSString *findAppGroupDir(void) {
    if (gAppGroupDir) return gAppGroupDir;
    NSFileManager *fm = [NSFileManager defaultManager];
    NSString *base = @"/var/mobile/Containers/Shared/AppGroup";
    for (NSString *sub in [fm contentsOfDirectoryAtPath:base error:nil] ?: @[]) {
        NSString *dir = [base stringByAppendingPathComponent:sub];
        if ([fm fileExistsAtPath:[dir stringByAppendingPathComponent:@"junior.marker"]]) { gAppGroupDir = dir; break; }
    }
    return gAppGroupDir;
}

// Hand the captured clip to the APP (which runs the proven STT + routing + action pipeline) via
// the shared app-group folder + a Darwin notification. Works while locked as long as the app is
// alive in the background; we also nudge it awake first.
static void handoffToApp(NSString *wav) {
    NSString *grp = findAppGroupDir();
    if (!grp) { NSLog(@"[daemon] app-group not found — open the app once so it writes its marker"); return; }
    NSString *dest = [grp stringByAppendingPathComponent:@"ptt_capture.wav"];
    NSFileManager *fm = [NSFileManager defaultManager];
    [fm removeItemAtPath:dest error:nil];
    NSError *e = nil;
    [fm copyItemAtPath:wav toPath:dest error:&e];
    if (e) { NSLog(@"[daemon] copy→appgroup failed: %@", e.localizedDescription); return; }
    chmod([dest fileSystemRepresentation], 0666);
    NSLog(@"[daemon] → handed audio to app (%@)", dest);
    CFNotificationCenterPostNotification(CFNotificationCenterGetDarwinNotifyCenter(),
        CFSTR("com.junior.voice.captured"), NULL, NULL, true);   // app alive case
    wakeApp();                                                                       // cold case
    sleep(2);
    CFNotificationCenterPostNotification(CFNotificationCenterGetDarwinNotifyCenter(),
        CFSTR("com.junior.voice.captured"), NULL, NULL, true);   // after launch
}

static void onTrigger(void) {
    if (gRecording) { NSLog(@"[daemon] trigger ignored — already recording"); return; }
    gRecording = YES;
    NSLog(@"[daemon] TRIGGER → capturing voice");
    NSString *wav = recordMic(6);
    if (wav) { handoffToApp(wav); unlink([wav fileSystemRepresentation]); }
    else NSLog(@"[daemon] no audio captured (mic blocked / silent)");
    gRecording = NO;
}

static void hidCallback(void *target, void *refcon, void *sender, IOHIDEventRef event) {
    if (IOHIDEventGetType(event) != kHIDEvtKeyboard) return;
    if (IOHIDEventGetIntegerValue(event, kFieldKbdUsagePage) != kHIDPageConsumer) return;
    CFIndex usage = IOHIDEventGetIntegerValue(event, kFieldKbdUsage);
    CFIndex down  = IOHIDEventGetIntegerValue(event, kFieldKbdDown);
    if (down != 1) return;                       // key-down only
    if (usage == kHIDUsageVolDown) {
        double now = CFAbsoluteTimeGetCurrent();
        NSLog(@"[daemon] vol-down (gap=%.2f)", now - gLastVolDown);
        if (now - gLastVolDown < 0.45) { gLastVolDown = 0; NSLog(@"[daemon] ⚡ DOUBLE vol-down → TRIGGER"); onTrigger(); }
        else gLastVolDown = now;
    }
}

// ── Main ─────────────────────────────────────────────────────────────────────
int main(int argc, char *argv[]) {
    @autoreleasepool {
        signal(SIGPIPE, SIG_IGN);

        // Load MRMediaRemote
        void *mr = dlopen("/System/Library/PrivateFrameworks/MediaRemote.framework/MediaRemote", RTLD_NOW);
        if (mr) gSendCommand = (MRSendCmdFn)dlsym(mr, "MRMediaRemoteSendCommand");
        NSLog(@"[daemon] MRMediaRemote: %s", gSendCommand ? "ok" : "MISSING");

        // Config from env vars (set in LaunchDaemon plist EnvironmentVariables)
        const char *u = getenv("JUNIOR_MAC_URL");
        const char *t = getenv("JUNIOR_TOKEN");
        const char *d = getenv("JUNIOR_DEVICE_ID");
        gMacURL   = u ? @(u) : @"http://192.168.1.47:4521";
        gToken    = t ? @(t) : @"";
        gDeviceId = d ? @(d) : @"iphone_x";
        gJBRoot   = jbrootFromArgv(argv[0]);
        gCurlPath = [gJBRoot stringByAppendingPathComponent:@"usr/bin/curl"];

        NSLog(@"[daemon] started | mac=%@ device=%@ jbroot=%@",
              gMacURL, gDeviceId, gJBRoot.length ? gJBRoot : @"(rootful)");
        NSLog(@"[daemon] curl=%@", gCurlPath);

        // Volume-button HID monitor (scheduled on this run loop). Catches presses system-wide,
        // even when the phone is locked or the app is closed.
        IOHIDEventSystemClientRef hid = IOHIDEventSystemClientCreate(kCFAllocatorDefault);
        if (hid) {
            IOHIDEventSystemClientSetMatching(hid, NULL);
            IOHIDEventSystemClientRegisterEventCallback(hid, hidCallback, NULL, NULL);
            IOHIDEventSystemClientScheduleWithRunLoop(hid, CFRunLoopGetCurrent(), kCFRunLoopDefaultMode);
            NSLog(@"[daemon] HID volume monitor active");
        } else {
            NSLog(@"[daemon] HID client create FAILED (entitlement?)");
        }

        // Poll the Mac for media commands every 2s via a run-loop timer (replaces sleep loop).
        __block NSUInteger tick = 0;
        CFRunLoopTimerRef timer = CFRunLoopTimerCreateWithHandler(
            kCFAllocatorDefault, CFAbsoluteTimeGetCurrent() + 1.0, 2.0, 0, 0,
            ^(CFRunLoopTimerRef t) {
                @autoreleasepool { poll_once(); tick++; }
                if (tick % 150 == 0) NSLog(@"[daemon] alive tick=%lu", (unsigned long)tick);
            });
        CFRunLoopAddTimer(CFRunLoopGetCurrent(), timer, kCFRunLoopDefaultMode);

        NSLog(@"[daemon] entering run loop");
        CFRunLoopRun();
    }
    return 0;
}
