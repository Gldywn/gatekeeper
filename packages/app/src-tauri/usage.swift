import Foundation

@_cdecl("usage_system_version")
public func usageSystemVersion() -> Int {
    ProcessInfo.processInfo.operatingSystemVersion.majorVersion
}

private final class UsageRequest: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    let done = DispatchSemaphore(value: 0)
    var status = 0

    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        if error == nil { status = (task.response as? HTTPURLResponse)?.statusCode ?? 0 }
        done.signal()
    }
}

@_cdecl("usage_post")
public func usagePost(_ ping: Bool, _ bytes: UnsafePointer<UInt8>, _ count: Int) -> Int {
    autoreleasepool {
        let domain = "dev.trygatekeeper.desktop"
        guard Bundle.main.bundleIdentifier == domain, count <= 512 else { return 0 }
        if ping {
            let defaults = UserDefaults.standard
            if defaults.object(forKey: "DailyPing") != nil && !defaults.bool(forKey: "DailyPing") {
                return 0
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
        return delegate.done.wait(timeout: .now() + 12) == .success ? delegate.status : 0
    }
}
