import AppKit

let arguments = CommandLine.arguments
let identifier = arguments[1]
let destination = arguments[2]
let inode = UInt64(arguments[3])!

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
    while !condition() && Date() < deadline {
        RunLoop.current.run(until: Date().addingTimeInterval(0.1))
    }
    return condition()
}

func start() -> Bool {
    guard NSWorkspace.shared.open(URL(fileURLWithPath: destination)),
          waitFor({ running().contains { $0.bundleURL?.path == destination } }),
          let app = running().first(where: { $0.bundleURL?.path == destination }) else { return false }
    RunLoop.current.run(until: Date().addingTimeInterval(3))
    return running().contains {
        $0.processIdentifier == app.processIdentifier && $0.bundleURL?.path == destination
    }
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
    guard !apps.isEmpty || start() else {
        print("Gatekeeper could not start.")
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
    print("Gatekeeper is still open. Check the quit request. Nothing was installed.")
    exit(2)
}

// Quit can wait for an in-app update. Only reopen the installed app if it was running.
guard unchanged(),
      renamex_np(arguments[4], destination, UInt32(inode == 0 ? RENAME_EXCL : RENAME_SWAP)) == 0 else {
    print("Could not replace Gatekeeper. Nothing was installed.")
    exit(apps.isEmpty ? 1 : 3)
}
guard start() else { exit(4) }
