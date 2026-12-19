import CoreML
import CryptoKit
import Foundation

@_cdecl("gatekeeper_laya_supported")
public func layaSupported() -> Bool {
    if #available(macOS 14, *) { return true }
    return false
}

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

private final class Laya {
    let model: MLModel
    let temperature: Double

    init?(_ path: String) {
        let config = MLModelConfiguration()
        config.computeUnits = .cpuAndGPU
        guard let loaded = try? MLModel(contentsOf: URL(fileURLWithPath: path), configuration: config),
              let metadata = loaded.modelDescription.metadata[.creatorDefinedKey] as? [String: String],
              let scales = metadata["temperature"]?.data(using: .utf8),
              let values = try? JSONDecoder().decode([Double].self, from: scales), values.count == 3,
              let buckets = metadata["temperature_by_options"]?.data(using: .utf8),
              let options = try? JSONDecoder().decode([String: Double].self, from: buckets) else { return nil }
        model = loaded
        temperature = options["noul:2"] ?? values[2]
        guard temperature.isFinite, temperature > 0 else { return nil }
    }

    func score(_ ids: UnsafePointer<Int32>, _ count: Int, _ no: Int, _ yes: Int) throws -> Double {
        let input = try MLMultiArray(shape: [1, 1024], dataType: .int32)
        let mask = try MLMultiArray(shape: [1, 1024], dataType: .int32)
        let markers = try MLMultiArray(shape: [1, 32, 1024], dataType: .float32)
        let kind = try MLMultiArray(shape: [1, 3], dataType: .float32)
        for i in 0..<1024 {
            input[i] = NSNumber(value: ids[i])
            mask[i] = i < count ? 1 : 0
        }
        markers.dataPointer.initializeMemory(as: Float.self, repeating: 0, count: markers.count)
        markers[no] = 1
        markers[1024 + yes] = 1
        kind[0] = 0
        kind[1] = 0
        kind[2] = 1
        let features = try MLDictionaryFeatureProvider(dictionary: [
            "input_ids": input, "attention_mask": mask, "marker_map": markers, "question_type": kind,
        ])
        let result = try model.prediction(from: features)
        guard let logits = result.featureValue(for: "logits")?.multiArrayValue, logits.count == 32,
              logits[0].doubleValue.isFinite, logits[1].doubleValue.isFinite else { return .nan }
        // Only the two marked options participate in the calibrated P(true).
        return 1 / (1 + exp((logits[0].doubleValue - logits[1].doubleValue) / temperature))
    }
}

@_cdecl("gatekeeper_laya_load")
public func loadLaya(_ path: UnsafePointer<CChar>) -> UnsafeMutableRawPointer? {
    autoreleasepool {
        guard let model = Laya(String(cString: path)) else { return nil }
        return Unmanaged.passRetained(model).toOpaque()
    }
}

@_cdecl("gatekeeper_laya_free")
public func freeLaya(_ ptr: UnsafeMutableRawPointer) {
    Unmanaged<Laya>.fromOpaque(ptr).release()
}

@_cdecl("gatekeeper_laya_score")
public func scoreLaya(_ ptr: UnsafeMutableRawPointer, _ ids: UnsafePointer<Int32>,
                      _ count: Int, _ no: Int, _ yes: Int) -> Double {
    autoreleasepool {
        let model = Unmanaged<Laya>.fromOpaque(ptr).takeUnretainedValue()
        return (try? model.score(ids, count, no, yes)) ?? .nan
    }
}
