// Explicit AppKit entry point for JuniorEar — the deterministic replacement for @main on the delegate.
// @main on an NSObject NSApplicationDelegate can leave the app "running" as a process without ever
// starting the NSApplication event loop (so applicationDidFinishLaunching — where push registration
// lives — never fires). This wires it up by hand and always boots.
import Cocoa

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
// Menu-bar agent, no Dock icon (matches LSUIElement in Info.plist). .accessory keeps it a background
// UI app that can still show a status item and receive remote notifications.
app.setActivationPolicy(.accessory)
app.run()
