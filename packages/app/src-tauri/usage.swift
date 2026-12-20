import Foundation

@_cdecl("usage_system_version")
public func usageSystemVersion() -> Int {
    ProcessInfo.processInfo.operatingSystemVersion.majorVersion
}

private final class UsageRequest: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    let done = DispatchSemaphore(value: 0)
    var success = false

    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        success = error == nil && (task.response as? HTTPURLResponse)?.statusCode == 204
        done.signal()
    }
}

@_cdecl("usage_post")
public func usagePost(_ ping: Bool, _ bytes: UnsafePointer<UInt8>, _ count: Int) -> Bool {
    autoreleasepool {
        let domain = "dev.trygatekeeper.desktop"
        guard Bundle.main.bundleIdentifier == domain, count <= 512 else { return false }
        if ping {
            guard let defaults = UserDefaults(suiteName: domain) else { return false }
            if defaults.object(forKey: "DailyPing") != nil && !defaults.bool(forKey: "DailyPing") {
                return false
            }
        }
        let base = URL(string: "https://usage.trygatekeeper.dev/v1/")!
        var request = URLRequest(url: base.appendingPathComponent(ping ? "ping" : "events"))
        request.httpMethod = "POST"
        request.httpBody = Data(bytes: bytes, count: count)
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("Gatekeeper", forHTTPHeaderField: "User-Agent")
        request.setValue("*", forHTTPHeaderField: "Accept-Language")
        let config = URLSessionConfiguration.ephemeral
        config.urlCache = nil
        config.httpCookieStorage = nil
        config.urlCredentialStorage = nil
        config.timeoutIntervalForResource = 10
        let delegate = UsageRequest()
        let session = URLSession(configuration: config, delegate: delegate, delegateQueue: nil)
        defer { session.invalidateAndCancel() }
        session.dataTask(with: request).resume()
        return delegate.done.wait(timeout: .now() + 12) == .success && delegate.success
    }
}
