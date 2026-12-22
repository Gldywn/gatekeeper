import AppKit

let arguments = CommandLine.arguments
let identifier = arguments[1]
let destination = arguments[2]
let inode = UInt64(arguments[3])!
let unavailable = "Gatekeeper or its service is unavailable. Answer any Keychain prompt, then run this command again.\n"

func running() -> [NSRunningApplication] {
    NSRunningApplication.runningApplications(withBundleIdentifier: identifier)
}

func unchanged() -> Bool {
    var info = stat()
    if lstat(destination, &info) == 0 { return info.st_ino == inode }
    return inode == 0 && errno == ENOENT
}

func waitFor(_ condition: () -> Bool) -> Bool {
    let deadline = Date().addingTimeInterval(30)
    while Date() < deadline {
        if condition() { return true }
        RunLoop.current.run(until: Date().addingTimeInterval(0.1))
    }
    return condition()
}

// The service listens only after opening the history database. A stale socket
// or another installation's service must not count as a successful launch.
func relayParent() -> pid_t? {
    let file = URL.applicationSupportDirectory.appending(path: "\(identifier)/installation")
    guard let value = try? String(contentsOf: file, encoding: .utf8),
          let id = UUID(uuidString: value) else { return nil }
    let token = id.uuidString.lowercased().replacingOccurrences(of: "-", with: "")
    let path = "/private/tmp/gk-\(token)/relay.sock"
    var address = sockaddr_un()
    address.sun_family = sa_family_t(AF_UNIX)
    address.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)
    withUnsafeMutableBytes(of: &address.sun_path) { $0.copyBytes(from: path.utf8) }
    let fd = socket(AF_UNIX, SOCK_STREAM, 0)
    guard fd >= 0 else { return nil }
    defer { close(fd) }
    guard fcntl(fd, F_SETFL, O_NONBLOCK) == 0 else { return nil }
    let connected = withUnsafePointer(to: &address) { ptr in
        ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) {
            connect(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size))
        }
    }
    var pid = pid_t()
    var length = socklen_t(MemoryLayout<pid_t>.size)
    var info = proc_bsdshortinfo()
    let size = Int32(MemoryLayout.size(ofValue: info))
    guard connected == 0,
          getsockopt(fd, SOL_LOCAL, LOCAL_PEERPID, &pid, &length) == 0, pid > 0,
          proc_pidinfo(pid, PROC_PIDT_SHORTBSDINFO, 0, &info, size) == size else { return nil }
    return pid_t(info.pbsi_ppid)
}

func start(_ existing: NSRunningApplication? = nil) -> Bool {
    guard existing != nil || NSWorkspace.shared.open(URL(fileURLWithPath: destination)) else { return false }
    var app = existing
    func ready() -> Bool {
        let current = running().first { $0.bundleURL?.path == destination }
        if app == nil { app = current }
        guard let pid = app?.processIdentifier, current?.processIdentifier == pid else { return false }
        return relayParent() == pid
    }
    guard waitFor(ready) else { return false }
    if existing != nil { return true }
    RunLoop.current.run(until: Date().addingTimeInterval(3))
    return ready()
}

let apps = running()
guard unchanged() else {
    print("The installed app changed. Nothing was installed.")
    exit(1)
}
// Another copy can hold the data directory lock. Never quit it on the user's behalf.
guard apps.allSatisfy({ $0.bundleURL?.path == destination && inode != 0 }) else {
    print("Close the other copy of Gatekeeper first.")
    exit(1)
}
if arguments.count == 4 {
    guard start(apps.first) else {
        fputs(unavailable, stderr)
        exit(1)
    }
    exit(0)
}

for app in apps {
    // System termination could bypass the query confirmation.
    DistributedNotificationCenter.default().postNotificationName(
        Notification.Name("dev.trygatekeeper.desktop.requestQuit"),
        object: String(app.processIdentifier), userInfo: nil, deliverImmediately: true)
}
guard waitFor({ running().isEmpty }) else {
    print("Gatekeeper is still open, so nothing was installed. Quit when ready, then run this command again.")
    exit(2)
}

// Quit can wait for an in-app update. Only reopen the installed app if it was running.
guard unchanged(),
      renamex_np(arguments[4], destination, UInt32(inode == 0 ? RENAME_EXCL : RENAME_SWAP)) == 0 else {
    print("Could not replace Gatekeeper. Nothing was installed.")
    exit(apps.isEmpty ? 1 : 3)
}
guard start() else {
    fputs(unavailable, stderr)
    exit(4)
}
