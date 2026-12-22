import Foundation

// Only AppKit is simulated. The installer uses real paths, inodes and renamex_np.
let scenario = ProcessInfo.processInfo.environment["scenario"]!
var active = scenario == "same" || scenario == "cleanup" ||
    (CommandLine.arguments.count == 5 && scenario != "first")
var launched = false

struct NSRunningApplication {
    let processIdentifier = 42
    let bundleURL: URL?

    static func runningApplications(withBundleIdentifier id: String) -> [Self] {
        precondition(id == "dev.trygatekeeper.fixture")
        if !active { return [] }
        let path = scenario == "other" ? "/another/Gatekeeper.app" : destination
        return [Self(bundleURL: URL(fileURLWithPath: path))]
    }
}

struct DistributedNotificationCenter {
    static func `default`() -> Self { Self() }

    func postNotificationName(_ name: Notification.Name, object: String,
                              userInfo: [String: String]?, deliverImmediately: Bool) {
        precondition(name.rawValue == "dev.trygatekeeper.desktop.requestQuit")
        precondition(object == "42" && deliverImmediately)
        print("quit requested")
        active = scenario == "busy"
        if scenario == "updated" {
            try! FileManager.default.moveItem(atPath: destination, toPath: "previous")
            try! FileManager.default.copyItem(atPath: "previous", toPath: destination)
        }
    }
}

struct NSWorkspace {
    static let shared = Self()
    func open(_ url: URL) -> Bool {
        precondition(url.path == destination && !active)
        print("open requested")
        if scenario == "open-fails" { return false }
        active = scenario != "never-starts"
        launched = true
        return true
    }
}

struct RunLoop {
    static let current = Self()
    func run(until date: Date) {
        if launched && scenario == "crash" { active = false }
        if !launched || !active { Thread.sleep(forTimeInterval: 0.01) }
    }
}
