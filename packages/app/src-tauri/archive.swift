import CryptoKit
import Foundation
import zlib

private let plainLimit = 8 * 1024 * 1024
private let sealedLimit = 9 * 1024 * 1024

private func gzip(_ data: Data, compress: Bool) -> Data? {
    var stream = z_stream()
    let size = Int32(MemoryLayout<z_stream>.size)
    let status = compress
        ? deflateInit2_(&stream, Z_DEFAULT_COMPRESSION, Z_DEFLATED, 31, 8, Z_DEFAULT_STRATEGY, ZLIB_VERSION, size)
        : inflateInit2_(&stream, 31, ZLIB_VERSION, size)
    guard status == Z_OK else { return nil }
    defer {
        if compress { deflateEnd(&stream) } else { inflateEnd(&stream) }
    }
    // A scratch byte distinguishes a full buffer from an over-limit expansion.
    let capacity = (compress ? sealedLimit : plainLimit) + 1
    var buffer = Data(count: capacity)
    let result: Int32 = data.withUnsafeBytes { input in
        buffer.withUnsafeMutableBytes { output in
            stream.next_in = UnsafeMutablePointer(mutating: input.bindMemory(to: UInt8.self).baseAddress)
            stream.avail_in = uInt(input.count)
            stream.next_out = output.bindMemory(to: UInt8.self).baseAddress
            stream.avail_out = uInt(output.count)
            return compress ? deflate(&stream, Z_FINISH) : inflate(&stream, Z_FINISH)
        }
    }
    guard result == Z_STREAM_END, stream.avail_in == 0, stream.avail_out > 0 else { return nil }
    buffer.count = Int(stream.total_out)
    return buffer
}

// The key never crosses the service channel. Authenticate the request ID before
// decompressing, so neither swapped rows nor unauthenticated input can be opened.
@_cdecl("gatekeeper_archive")
public func archive(
    seal: Bool, keyBytes: UnsafeRawPointer, request: UnsafePointer<CChar>,
    input: UnsafeRawPointer, count: Int, output: UnsafeMutableRawPointer, capacity: Int
) -> Int {
    let key = SymmetricKey(data: Data(bytes: keyBytes, count: 32))
    let aad = Data(("gatekeeper.result.v1/" + String(cString: request)).utf8)
    let source = Data(bytes: input, count: count)
    let result: Data
    do {
        if seal {
            guard count <= plainLimit, let bytes = gzip(source, compress: true),
                let box = try AES.GCM.seal(bytes, using: key, authenticating: aad).combined,
                box.count <= sealedLimit else { return 0 }
            result = box.base64EncodedData()
        } else {
            guard let box = Data(base64Encoded: source), box.count <= sealedLimit else { return 0 }
            let bytes = try AES.GCM.open(AES.GCM.SealedBox(combined: box), using: key, authenticating: aad)
            guard let plain = gzip(bytes, compress: false) else { return 0 }
            result = plain
        }
    } catch { return 0 }
    guard result.count <= capacity else { return 0 }
    result.copyBytes(to: output.assumingMemoryBound(to: UInt8.self), count: result.count)
    return result.count
}
