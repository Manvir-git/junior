import Foundation

let juniorDir = NSHomeDirectory() + "/.junior"
let eventPath = juniorDir + "/music_event.json"

// ensure ~/.junior exists
try? FileManager.default.createDirectory(atPath: juniorDir, withIntermediateDirectories: true)

func writeEvent(_ info: [AnyHashable: Any]) {
  let event: [String: Any] = [
    "song":      info["Name"]         as? String ?? "",
    "artist":    info["Artist"]       as? String ?? "",
    "duration":  info["Total Time"]   as? Double ?? 0,
    "position":  info["Elapsed Time"] as? Double ?? 0,
    "state":     info["Player State"] as? String ?? "",
    "timestamp": ISO8601DateFormatter().string(from: Date()),
  ]
  guard let data = try? JSONSerialization.data(withJSONObject: event, options: [.prettyPrinted])
  else { return }
  let tmp = eventPath + ".tmp"
  try? data.write(to: URL(fileURLWithPath: tmp))
  try? FileManager.default.moveItem(atPath: tmp, toPath: eventPath)
}

DistributedNotificationCenter.default().addObserver(
  forName: NSNotification.Name("com.apple.Music.playerInfo"),
  object: nil,
  queue: .main
) { notification in
  if let info = notification.userInfo {
    writeEvent(info)
  }
}

print("Music observer running...")
RunLoop.main.run()
