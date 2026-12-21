import CryptoKit
import Foundation

private func allowed(_ url: URL, release: Bool) -> Bool {
    guard url.scheme == "https", let host = url.host, url.user == nil,
          url.password == nil, url.port == nil || url.port == 443 else { return false }
    return release ? host == "release-assets.githubusercontent.com"
                   : host == "huggingface.co" || host.hasSuffix(".hf.co")
}

@_cdecl("gatekeeper_redirect")
public func redirect(_ value: UnsafePointer<CChar>, _ release: Bool) -> Bool {
    guard let url = URL(string: String(cString: value)) else { return false }
    return allowed(url, release: release)
}

private final class Transfer: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    let file: FileHandle
    let size: UInt64
    let release: Bool
    let done = DispatchSemaphore(value: 0)
    var received: UInt64 = 0
    var success = false

    init(_ file: FileHandle, size: UInt64, release: Bool) {
        self.release = release
        self.file = file
        self.size = size
    }

    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        guard let url = request.url, allowed(url, release: release)
        else { return completionHandler(nil) }
        completionHandler(request)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        guard UInt64(data.count) <= size - received else { return dataTask.cancel() }
        do {
            try file.write(contentsOf: data)
            received += UInt64(data.count)
        } catch { dataTask.cancel() }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        success = error == nil && (task.response as? HTTPURLResponse)?.statusCode == 200 && received == size
        done.signal()
    }
}

@_cdecl("gatekeeper_download")
public func download(_ source: UnsafePointer<CChar>, _ path: UnsafePointer<CChar>, _ size: UInt64,
                     _ release: Bool,
                     _ context: UnsafeRawPointer, _ progress: @convention(c) (UnsafeRawPointer, UInt64) -> Bool) -> Bool {
    autoreleasepool {
        guard let url = URL(string: String(cString: source)),
              let file = FileHandle(forWritingAtPath: String(cString: path)) else { return false }
        let delegate = Transfer(file, size: size, release: release)
        let config = URLSessionConfiguration.ephemeral
        config.urlCache = nil
        config.httpCookieStorage = nil
        config.urlCredentialStorage = nil
        // A slow but active transfer of the weights can take hours.
        config.timeoutIntervalForRequest = 60
        let session = URLSession(configuration: config, delegate: delegate, delegateQueue: nil)
        defer { session.invalidateAndCancel() }
        let task = session.dataTask(with: url)
        task.resume()
        while delegate.done.wait(timeout: .now() + 0.1) == .timedOut {
            if !progress(context, UInt64(clamping: task.countOfBytesReceived)) { task.cancel() }
        }
        do { try file.close() } catch { return false }
        return delegate.success
    }
}

@_cdecl("gatekeeper_verify")
public func verify(_ path: UnsafePointer<CChar>, _ expected: UnsafePointer<CChar>,
                   _ context: UnsafeRawPointer?, _ active: @convention(c) (UnsafeRawPointer?) -> Bool) -> Bool {
    autoreleasepool {
        guard let file = FileHandle(forReadingAtPath: String(cString: path)) else { return false }
        defer { try? file.close() }
        var hash = SHA256()
        do {
            while let chunk = try file.read(upToCount: 1024 * 1024), !chunk.isEmpty {
                guard active(context) else { return false }
                hash.update(data: chunk)
            }
        } catch { return false }
        return hash.finalize().map { String(format: "%02x", $0) }.joined() == String(cString: expected)
    }
}
