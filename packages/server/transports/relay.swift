import Darwin
import Foundation

private typealias Message = [String: Any]
private let unavailable = "Gatekeeper is unavailable."
private let interrupted = "The connection was lost. The query may have run. Ask the user to check the Audit Trail before submitting it again."
private let incompatible = "This Gatekeeper version is not compatible. Update Gatekeeper, then reconnect."

private func connectPrivate(_ path: String) -> Int32 {
    var address = sockaddr_un()
    let bytes = Array(path.utf8) + [0]
    var dir = stat()
    guard path.hasPrefix("/"), lstat((path as NSString).deletingLastPathComponent, &dir) == 0,
          dir.st_uid == getuid(), dir.st_mode & S_IFMT == S_IFDIR,
          dir.st_mode & 0o077 == 0 else { return -1 }
    guard bytes.count <= MemoryLayout.size(ofValue: address.sun_path) else { return -1 }
    address.sun_family = sa_family_t(AF_UNIX)
    address.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)
    withUnsafeMutableBytes(of: &address.sun_path) { $0.copyBytes(from: bytes) }
    let fd = socket(AF_UNIX, SOCK_STREAM, 0)
    guard fd >= 0 else { return -1 }
    var timeout = timeval(tv_sec: 5, tv_usec: 0)
    let size = socklen_t(MemoryLayout<timeval>.size)
    let connected = withUnsafePointer(to: &address) { ptr in
        ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) {
            connect(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size))
        }
    }
    guard connected == 0, setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &timeout, size) == 0 else {
        close(fd)
        return -1
    }
    return fd
}

private func sendLine(_ fd: Int32, _ line: Data) -> Bool {
    (line + Data([10])).withUnsafeBytes { bytes in
        var sent = 0
        while sent < bytes.count {
            let count = write(fd, bytes.baseAddress! + sent, bytes.count - sent)
            if count < 0 && errno == EINTR { continue }
            guard count > 0 else { return false }
            sent += count
        }
        return true
    }
}

private struct Lines {
    var partial = Data()

    mutating func readFrom(_ fd: Int32, limit: Int) -> [Data]? {
        var bytes = [UInt8](repeating: 0, count: 16384)
        let count = read(fd, &bytes, bytes.count)
        if count < 0 && errno == EINTR { return [] }
        guard count > 0 else { return nil }
        var result: [Data] = []
        for part in bytes.prefix(count).split(separator: 10, omittingEmptySubsequences: false) {
            partial.append(contentsOf: part)
            guard partial.count <= limit else { return nil }
            if part.endIndex < count {
                result.append(partial)
                partial = Data()
            }
        }
        return result
    }
}

private func fail(_ id: AnyHashable, _ message: String) {
    let reply: Message = ["jsonrpc": "2.0", "id": id.base, "error": ["code": -32000, "message": message]]
    guard let line = try? JSONSerialization.data(withJSONObject: reply), sendLine(STDOUT_FILENO, line) else {
        exit(1)
    }
}

private func decode(_ line: Data) -> Message? {
    try? JSONSerialization.jsonObject(with: line) as? Message
}

private func preserves(_ original: NSDictionary, in current: NSDictionary) -> Bool {
    original.allKeys.allSatisfy { key in
        if let nested = original[key] as? NSDictionary {
            guard let updated = current[key] as? NSDictionary else { return false }
            return preserves(nested, in: updated)
        }
        return (original[key] as? NSObject)?.isEqual(current[key]) == true
    }
}

// Only the handshake survives a connection. After a lost reply we cannot tell
// whether a proposal was recorded, even if the new session has an empty queue.
private final class Relay {
    enum Phase { case offline, hello, starting, ready }
    var phase = Phase.offline
    var fd: Int32 = -1
    var input = Lines()
    var replies = Lines()
    var initialize: (id: AnyHashable, message: Message)?
    var capabilities: NSDictionary?
    var revision: String?
    var initialized = false
    var pending = Set<AnyHashable>()
    var deadline = Double.infinity
    var retryAt = 0.0
    var now: Double { ProcessInfo.processInfo.systemUptime }

    func disconnect() {
        if fd >= 0 { close(fd) }
        fd = -1
        phase = .offline
        replies = Lines()
        retryAt = now + 0.5
        for id in pending { fail(id, interrupted) }
        pending.removeAll()
    }

    func reject() -> Never {
        if capabilities == nil, let id = initialize?.id { fail(id, incompatible) }
        fputs(incompatible + "\n", stderr)
        exit(1)
    }

    func client(_ line: Data) {
        guard let msg = decode(line), let method = msg["method"] as? String else { return }
        if method == "notifications/initialized" && msg["id"] == nil {
            if capabilities != nil && !initialized {
                initialized = true
                if phase == .ready { finishHandshake() }
            }
            return
        }
        guard let id = msg["id"] as? AnyHashable else {
            // Cancelled handlers send no reply to release this slot.
            if method == "notifications/cancelled", let params = msg["params"] as? Message,
               let request = params["requestId"] as? AnyHashable {
                pending.remove(request)
            }
            if phase == .ready && initialized && !sendLine(fd, line) { disconnect() }
            return
        }
        guard msg["id"] is String || msg["id"] is Int else { return }
        if method == "initialize" && initialize == nil {
            // Keep the parsed message so duplicate keys cannot hide a different method.
            initialize = (id, msg)
            deadline = now + 5
            return
        }
        guard phase == .ready, initialized, method != "initialize" else {
            fail(id, unavailable)
            return
        }
        guard pending.count < 128 else {
            fail(id, unavailable)
            return
        }
        guard pending.insert(id).inserted else {
            disconnect()
            return
        }
        if !sendLine(fd, line) { disconnect() }
    }

    func finishHandshake() {
        let notification = Data(#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#.utf8)
        if !sendLine(fd, notification) { disconnect() }
    }

    func service(_ line: Data) {
        switch phase {
        case .offline: return
        case .hello:
            guard line == Data("Gatekeeper/1".utf8), var call = initialize?.message,
                  var params = call["params"] as? Message else { reject() }
            // A newer service could otherwise select a revision the client never accepted.
            if let revision {
                params["protocolVersion"] = revision
                call["params"] = params
            }
            guard let data = try? JSONSerialization.data(withJSONObject: call) else { reject() }
            phase = .starting
            if !sendLine(fd, data) { disconnect() }
        case .starting:
            guard let msg = decode(line), msg["id"] as? AnyHashable == initialize?.id,
                  let result = msg["result"] as? Message,
                  let version = result["protocolVersion"] as? String,
                  let caps = result["capabilities"] as? NSDictionary else { reject() }
            phase = .ready
            deadline = .infinity
            if let original = capabilities {
                guard version == revision, preserves(original, in: caps) else { reject() }
                if initialized { finishHandshake() }
            } else {
                capabilities = caps
                revision = version
                if !sendLine(STDOUT_FILENO, line) { exit(1) }
            }
        case .ready:
            if let id = decode(line)?["id"] as? AnyHashable, pending.remove(id) == nil { return }
            if !sendLine(STDOUT_FILENO, line) { exit(1) }
        }
    }

    func run(_ path: String, version: String) {
        signal(SIGPIPE, SIG_IGN)
        while true {
            if now >= deadline {
                if capabilities == nil, let id = initialize?.id {
                    fail(id, unavailable)
                    initialize = nil
                }
                disconnect()
                deadline = .infinity
            }
            if phase == .offline && initialize != nil && now >= retryAt {
                fd = connectPrivate(path)
                if fd < 0 {
                    retryAt = now + 0.5
                } else {
                    phase = .hello
                    deadline = min(deadline, now + 5)
                    if !sendLine(fd, Data("Gatekeeper/1 \(version)".utf8)) { disconnect() }
                }
            }
            var sources = [pollfd(fd: STDIN_FILENO, events: Int16(POLLIN), revents: 0),
                           pollfd(fd: fd, events: Int16(POLLIN), revents: 0)]
            let wake = phase == .offline && initialize != nil ? min(deadline, retryAt) : deadline
            let timeout = wake.isFinite ? Int32(max(0, ceil((wake - now) * 1000))) : -1
            if poll(&sources, 2, timeout) < 0 {
                if errno == EINTR { continue }
                return
            }
            if sources[1].revents != 0 {
                if let lines = replies.readFrom(fd, limit: 32 * 1024 * 1024) {
                    for line in lines { service(line) }
                } else { disconnect() }
            }
            if sources[0].revents != 0 {
                guard let lines = input.readFrom(STDIN_FILENO, limit: 1024 * 1024) else { return }
                for line in lines { client(line) }
            }
        }
    }
}

@main
struct GatekeeperRelay {
    static func main() {
        guard CommandLine.arguments.count == 2 else { exit(64) }
        let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String
        Relay().run(CommandLine.arguments[1], version: version ?? "Unknown")
    }
}
