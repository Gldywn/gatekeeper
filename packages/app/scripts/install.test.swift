import Foundation

// Simulate AppKit and the kernel's relay owner. The filesystem swap is real.
let scenario = ProcessInfo.processInfo.environment["scenario"]!
var active = ["same", "cleanup", "same-unavailable"].contains(scenario) ||
    (CommandLine.arguments.count == 5 && scenario != "first")
var launched = false
var probes = 0

func relayParent() -> pid_t? {
    probes += 1
    print("relay probe")
    switch scenario {
    case "no-service", "same-unavailable": return nil
    case "other-service": return 43
    case "late-service" where probes == 1: return nil
    case "lost-service" where probes > 1: return nil
    default: return 42
    }
}

struct NSRunningApplication {
    let processIdentifier: pid_t = 42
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
        if scenario == "unexpected" { exit(17) }
        if scenario == "killed" { kill(getpid(), SIGKILL) }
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
        if scenario == "killed-after" && arguments.count == 5 { kill(getpid(), SIGKILL) }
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
        Thread.sleep(forTimeInterval: 0.01)
    }
}
