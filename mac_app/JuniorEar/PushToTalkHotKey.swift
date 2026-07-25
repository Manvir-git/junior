// PushToTalkHotKey.swift — hold-to-talk. Manvir: "add a shortcut key to mic — hold to talk."
//
// Hold the RIGHT OPTION key anywhere → Junior starts listening (orb lights up); release → he fires
// what you said. No wake word, no wondering if he heard you.
//
// v2 (2026-07-25): CGEventTap instead of NSEvent global monitors. On macOS 26 the NSEvent keyboard
// monitors silently receive NOTHING without Input Monitoring permission (Accessibility alone isn't
// enough) — "active" in the log but dead in practice, exactly the field bug. A CGEventTap (a) fails
// LOUDLY (tapCreate returns nil → we log the exact System Settings pane to open) and (b) registers
// the app in Privacy ▸ Input Monitoring so the user can actually enable it. Listen-only, session tap.
// Right Option = keyCode 61; tunable via `juniorPTTKeyCode`.

import Cocoa
import ApplicationServices

final class PushToTalkHotKey {
    static let shared = PushToTalkHotKey()

    private var eventTap: CFMachPort?
    private var runLoopSource: CFRunLoopSource?
    private var globalMon: Any?      // NSEvent fallback if the tap can't be created
    private var localMon: Any?
    private var held = false
    private var log: (String) -> Void = { print($0) }
    private var keyCode: Int64 {
        Int64(UserDefaults.standard.object(forKey: "juniorPTTKeyCode") as? Int ?? 61)   // Right Option
    }

    var isRunning: Bool { eventTap != nil || globalMon != nil }
    static var accessibilityTrusted: Bool { AXIsProcessTrusted() }
    static func promptAccessibility() {
        let opts = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
        _ = AXIsProcessTrustedWithOptions(opts)
    }
    static func openInputMonitoringSettings() {
        if let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_ListenEvent") {
            NSWorkspace.shared.open(url)
        }
    }

    func setLogger(_ f: @escaping (String) -> Void) { log = f }

    func start() {
        guard eventTap == nil else { return }
        let mask = CGEventMask(1 << CGEventType.flagsChanged.rawValue)
        let callback: CGEventTapCallBack = { _, type, event, refcon in
            if let refcon {
                let me = Unmanaged<PushToTalkHotKey>.fromOpaque(refcon).takeUnretainedValue()
                me.handleCG(type: type, event: event)
            }
            return Unmanaged.passUnretained(event)
        }
        eventTap = CGEvent.tapCreate(tap: .cgSessionEventTap,
                                     place: .headInsertEventTap,
                                     options: .listenOnly,
                                     eventsOfInterest: mask,
                                     callback: callback,
                                     userInfo: Unmanaged.passUnretained(self).toOpaque())
        if let tap = eventTap {
            runLoopSource = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0)
            CFRunLoopAddSource(CFRunLoopGetMain(), runLoopSource, .commonModes)
            CGEvent.tapEnable(tap: tap, enable: true)
            log("🎙 hold-to-talk armed (Right ⌥, event tap live)")
        } else {
            // No Input Monitoring permission. The attempt registers JuniorEar in the pane — tell the
            // user EXACTLY where to flip it, and fall back to NSEvent monitors (work if Accessibility
            // happens to be enough on this OS build).
            log("⚠️ hold-to-talk needs INPUT MONITORING: System Settings ▸ Privacy & Security ▸ Input Monitoring → enable JuniorEar, then relaunch. (Falling back to basic monitor for now.)")
            globalMon = NSEvent.addGlobalMonitorForEvents(matching: [.flagsChanged]) { [weak self] e in self?.handleNS(e) }
            localMon  = NSEvent.addLocalMonitorForEvents(matching: [.flagsChanged]) { [weak self] e in self?.handleNS(e); return e }
        }
    }

    func stop() {
        if let tap = eventTap {
            CGEvent.tapEnable(tap: tap, enable: false)
            if let src = runLoopSource { CFRunLoopRemoveSource(CFRunLoopGetMain(), src, .commonModes) }
            eventTap = nil; runLoopSource = nil
        }
        if let g = globalMon { NSEvent.removeMonitor(g); globalMon = nil }
        if let l = localMon  { NSEvent.removeMonitor(l);  localMon  = nil }
        if held { held = false; Ear.shared.endPushToTalk() }
    }

    private func handleCG(type: CGEventType, event: CGEvent) {
        // macOS disables a tap that stalls — re-enable, never die silently.
        if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
            if let tap = eventTap { CGEvent.tapEnable(tap: tap, enable: true) }
            return
        }
        guard event.getIntegerValueField(.keyboardEventKeycode) == keyCode else { return }
        let down = event.flags.contains(.maskAlternate)
        DispatchQueue.main.async { self.transition(down: down) }
    }

    private func handleNS(_ e: NSEvent) {
        guard Int64(e.keyCode) == keyCode else { return }
        transition(down: e.modifierFlags.contains(.option))
    }

    private func transition(down: Bool) {
        if down, !held { held = true; log("🎙 hold-to-talk: listening…"); Ear.shared.beginPushToTalk() }
        else if !down, held { held = false; Ear.shared.endPushToTalk() }
    }
}
