import CryptoKit
import Darwin
import Foundation

private typealias Message = [String: Any]
private let unavailable = "Gatekeeper is unavailable."
private let denied = "Gatekeeper denied access. Ask the user to connect this agent again."
private let interrupted = "The connection was lost. The query may have run. Ask the user to check the Audit Trail before submitting it again."
private let incompatible = "Gatekeeper version mismatch."

private func connectPrivate(_ path: String) -> (Int32, pid_t)? {
    var address = sockaddr_un()
    let bytes = Array(path.utf8) + [0]
    var dir = stat()
    var file = stat()
    guard path.hasPrefix("/"), lstat((path as NSString).deletingLastPathComponent, &dir) == 0,
          dir.st_uid == getuid(), dir.st_mode & S_IFMT == S_IFDIR,
          dir.st_mode & 0o077 == 0, lstat(path, &file) == 0, file.st_uid == getuid(),
          file.st_mode & S_IFMT == S_IFSOCK, file.st_mode & 0o077 == 0 else { return nil }
    guard bytes.count <= MemoryLayout.size(ofValue: address.sun_path) else { return nil }
    address.sun_family = sa_family_t(AF_UNIX)
    address.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)
    withUnsafeMutableBytes(of: &address.sun_path) { $0.copyBytes(from: bytes) }
    let fd = socket(AF_UNIX, SOCK_STREAM, 0)
    guard fd >= 0 else { return nil }
    var timeout = timeval(tv_sec: 5, tv_usec: 0)
    let size = socklen_t(MemoryLayout<timeval>.size)
    let connected = withUnsafePointer(to: &address) { ptr in
        ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) {
            connect(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size))
        }
    }
    var uid = uid_t()
    var gid = gid_t()
    var pid = pid_t()
    var length = socklen_t(MemoryLayout<pid_t>.size)
    guard connected == 0, getpeereid(fd, &uid, &gid) == 0, uid == getuid(),
          getsockopt(fd, SOL_LOCAL, LOCAL_PEERPID, &pid, &length) == 0, pid > 0,
          setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &timeout, size) == 0 else {
        close(fd)
        return nil
    }
    return (fd, pid)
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
    enum Phase: Equatable { case offline, verifying(Data), hello, starting, ready }
    let serviceKey: Curve25519.Signing.PublicKey
    let secret: Data

    init(serviceKey: Curve25519.Signing.PublicKey, secret: Data) {
        self.serviceKey = serviceKey
        self.secret = secret
    }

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

    func reject(_ message: String = incompatible) -> Never {
        if capabilities == nil, let id = initialize?.id { fail(id, message) }
        fputs(message + "\n", stderr)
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
        case .verifying(let challenge):
            if line == Data("Unsupported".utf8) { reject() }
            guard let signature = Data(base64Encoded: line),
                  serviceKey.isValidSignature(signature, for: challenge) else {
                disconnect()
                return
            }
            phase = .hello
            if !sendLine(fd, secret) { disconnect() }
        case .hello:
            if line == Data("Denied".utf8) { reject(denied) }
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
                if let (socket, pid) = connectPrivate(path) {
                    fd = socket
                    let nonce = Data((0..<32).map { _ in UInt8.random(in: 0...255) })
                    let hello = "Gatekeeper/1 \(version) \(nonce.base64EncodedString())"
                    phase = .verifying(Data("\(hello) \(pid)".utf8))
                    deadline = min(deadline, now + 5)
                    if !sendLine(fd, Data(hello.utf8)) { disconnect() }
                } else {
                    retryAt = now + 0.5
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
        #if BUNDLED
        guard CommandLine.arguments.count == 3, CommandLine.arguments[1] == "--access" else { exit(64) }
        let reference = CommandLine.arguments[2]
        let parts = reference.split(separator: "-")
        guard parts.count >= 3, reference.utf8.count <= 96 else { exit(64) }
        let installation = parts[parts.count - 2]
        guard installation.count == 32, installation.allSatisfy({ $0.isHexDigit }) else { exit(64) }
        let directory = "/private/tmp/gk-\(installation)"
        signal(SIGPIPE, SIG_IGN)
        guard let (channel, _) = connectPrivate(directory + "/access.sock") else { exit(1) }
        var timeout = timeval(tv_sec: 5, tv_usec: 0)
        let pipe = FileHandle(fileDescriptor: channel)
        guard setsockopt(channel, SOL_SOCKET, SO_RCVTIMEO, &timeout,
                         socklen_t(MemoryLayout<timeval>.size)) == 0,
              sendLine(channel, Data(reference.utf8)) else { exit(1) }
        let data = pipe.readData(ofLength: 75)
        guard data.count == 75,
              let key = try? Curve25519.Signing.PublicKey(rawRepresentation: data.prefix(32))
        else { exit(1) }
        let path = directory + "/relay.sock"
        #else
        let path = CommandLine.arguments[1]
        let pipe = FileHandle(fileDescriptor: 3)
        guard CommandLine.arguments.count == 2, let data = try? pipe.readToEnd(),
              data.count == 75,
              let key = try? Curve25519.Signing.PublicKey(rawRepresentation: data.prefix(32))
        else { exit(64) }
        #endif
        pipe.closeFile()
        let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String
        Relay(serviceKey: key, secret: data.suffix(43)).run(path, version: version ?? "Unknown")
    }
}
