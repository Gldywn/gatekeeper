// Draws screens in WebKit, the engine of the app, under the app's own policy, and saves them.
// It reads the built pages and the list, writes to the output folder and opens no connection.
// usage: capture <built pages> <tauri.conf.json> <screens.json> <output folder>
import AppKit
import WebKit

struct Screen: Decodable {
  let name: String
  let query: String
  let width: Int
  let height: Int
  let steps: [String]
}

let paths = CommandLine.arguments.dropFirst().map { URL(fileURLWithPath: $0).standardizedFileURL }
let (pages, output) = (paths[0], paths[3])
var screens = try JSONDecoder().decode([Screen].self, from: Data(contentsOf: paths[2]))[...]

struct Host: Decodable {
  struct App: Decodable { let security: Security }
  struct Security: Decodable { let csp: String }
  let app: App
}
// The app's own policy, and a second one after the comma: no connection at all, not even to the
// host's channel, which the preview replaces.
let policy =
  try JSONDecoder().decode(Host.self, from: Data(contentsOf: paths[1])).app.security.csp
  + ", connect-src 'none'"

final class Pages: NSObject, WKURLSchemeHandler, WKNavigationDelegate {
  let types = [
    "html": "text/html", "js": "text/javascript", "css": "text/css", "svg": "image/svg+xml",
    "png": "image/png", "woff2": "font/woff2", "wasm": "application/wasm",
  ]
  func webView(_ view: WKWebView, start task: WKURLSchemeTask) {
    let url = task.request.url!
    let file = pages.appendingPathComponent(url.path).standardizedFileURL
    let data = file.path.hasPrefix(pages.path + "/") ? try? Data(contentsOf: file) : nil
    let headers = [
      "Content-Type": types[file.pathExtension] ?? "application/octet-stream",
      "Content-Security-Policy": policy,
    ]
    task.didReceive(
      HTTPURLResponse(
        url: url, statusCode: data == nil ? 404 : 200, httpVersion: "HTTP/1.1",
        headerFields: headers)!)
    task.didReceive(data ?? Data())
    task.didFinish()
  }
  func webView(_ view: WKWebView, stop task: WKURLSchemeTask) {}
  // The policy of the page does not cover where a link or a script sends the window.
  func webView(
    _ view: WKWebView, decidePolicyFor action: WKNavigationAction,
    decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void
  ) {
    let url = action.request.url
    decisionHandler(url?.scheme == "tauri" && url?.host == "localhost" ? .allow : .cancel)
  }
}

struct Failure: Error, CustomStringConvertible { let description: String }

@MainActor func draw(_ screen: Screen) async throws -> String {
  let configuration = WKWebViewConfiguration()
  configuration.websiteDataStore = .nonPersistent()
  let server = Pages()
  configuration.setURLSchemeHandler(server, forURLScheme: "tauri")
  let frame = NSRect(x: -20000, y: -20000, width: screen.width, height: screen.height)
  let view = WKWebView(frame: frame, configuration: configuration)
  view.navigationDelegate = server
  // The window is transparent, behind every other and far off the screen: nobody sees it.
  let window = NSWindow(
    contentRect: frame, styleMask: .borderless, backing: .buffered, defer: false)
  window.isReleasedWhenClosed = false
  window.alphaValue = 0
  window.ignoresMouseEvents = true
  window.contentView = view
  window.setFrameOrigin(frame.origin)
  window.orderBack(nil)
  defer { window.close() }
  // Without this private switch WebKit treats the page as hidden and stops its animations.
  if view.responds(to: Selector(("_setWindowOcclusionDetectionEnabled:"))) {
    view.setValue(false, forKey: "windowOcclusionDetectionEnabled")
  }
  func run(_ script: String, _ arguments: [String: Any] = [:]) async throws -> Any? {
    try await view.callAsyncJavaScript(script, arguments: arguments, contentWorld: .page)
  }
  // WebKit can drop a long call without an answer, so the page keeps the answer and we collect it.
  func ask(_ expression: String, _ arguments: [String: Any] = [:]) async throws -> String {
    _ = try await run(
      """
      window.answer = null
      \(expression).then(
        (value) => { window.answer = { value: JSON.stringify(value ?? null) } },
        (error) => { window.answer = { error: `${error}` } })
      """, arguments)
    for _ in 0..<600 {
      try await Task.sleep(nanoseconds: 50_000_000)
      guard let answer = try await run("return window.answer") as? [String: String] else { continue }
      if let value = answer["value"] { return value }
      throw Failure(description: answer["error"] ?? "Unknown failure")
    }
    throw Failure(description: "The page did not answer")
  }

  var address = URLComponents(string: "tauri://localhost/captures/index.html")!
  address.percentEncodedQuery = screen.query
  view.load(URLRequest(url: address.url!))
  var ready = false
  for _ in 0..<200 where !ready {
    try await Task.sleep(nanoseconds: 50_000_000)
    ready = (try? await run("return !!window.capture")) as? Bool ?? false
  }
  guard ready else { throw Failure(description: "The page did not start") }

  _ = try await ask("window.capture.show(steps)", ["steps": screen.steps])
  let image = try await view.takeSnapshot(configuration: nil)
  let bitmap = NSBitmapImageRep(data: image.tiffRepresentation!)!
  try bitmap.representation(using: .png, properties: [:])!
    .write(to: output.appendingPathComponent(screen.name + ".png"))
  return try await ask("window.capture.check()")
}

@MainActor func work() async {
  while let screen = screens.popFirst() {
    let result: String
    do { result = try await draw(screen) } catch {
      let reason =
        (error as NSError).userInfo["WKJavaScriptExceptionMessage"] as? String ?? "\(error)"
      let finding = [["rule": "step", "what": reason, "detail": "the screen was not reached"]]
      result = String(data: try! JSONEncoder().encode(finding), encoding: .utf8)!
    }
    let file = output.appendingPathComponent(screen.name + ".json")
    do { try result.write(to: file, atomically: true, encoding: .utf8) } catch {
      FileHandle.standardError.write(Data("\(error)\n".utf8))
      exit(1)
    }
  }
}

NSApplication.shared.setActivationPolicy(.prohibited)
Task { @MainActor in
  await withTaskGroup(of: Void.self) { group in
    for _ in 0..<4 { group.addTask { await work() } }
  }
  exit(0)
}
NSApplication.shared.run()
