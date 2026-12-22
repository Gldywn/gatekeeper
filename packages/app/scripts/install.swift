import AppKit

let arguments = CommandLine.arguments
let identifier = arguments[1]
let destination = arguments[2]
let inode = UInt64(arguments[3])!
let staged = arguments[4]

func running() -> [NSRunningApplication] {
    NSRunningApplication.runningApplications(withBundleIdentifier: identifier)
}

// Another copy can hold the data directory lock. Never quit it on the user's behalf.
let apps = running()
guard apps.allSatisfy({ $0.bundleURL?.path == destination && inode != 0 }) else {
    print("Close the other copy of Gatekeeper first.")
    exit(2)
}
for app in apps {
    // Older builds ignore this request. A system terminate could bypass the query confirmation.
    DistributedNotificationCenter.default().postNotificationName(
        Notification.Name("dev.trygatekeeper.desktop.requestQuit"),
        object: String(app.processIdentifier), userInfo: nil, deliverImmediately: true)
}
let deadline = Date().addingTimeInterval(30)
while apps.contains(where: { !$0.isTerminated }) && Date() < deadline {
    RunLoop.current.run(until: Date().addingTimeInterval(0.1))
}
guard apps.allSatisfy({ $0.isTerminated }), running().isEmpty else {
    print("Gatekeeper did not quit. Nothing was installed.")
    exit(2)
}

// Quit can wait for an in-app update. Do not replace a different bundle after that wait.
var info = stat()
if inode != 0 && (lstat(destination, &info) != 0 || info.st_ino != inode) {
    print("The installed app changed. Try again.")
    exit(2)
}
guard renamex_np(staged, destination, UInt32(inode == 0 ? RENAME_EXCL : RENAME_SWAP)) == 0 else {
    perror("Could not install Gatekeeper")
    exit(1)
}
