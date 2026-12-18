import AppKit
import CoreLocation
#if canImport(FoundationModels)
  import FoundationModels
#endif
import Security
import UniformTypeIdentifiers
import WebKit

private let origin = URL(string: "suite://app/index.html")!
private let resources = Bundle.main.resourceURL!

/// A blob URL the bundled page made (`blob:suite://app/<uuid>`), such as Drive's PDF preview.
private func isAppBlob(_ url: URL?) -> Bool {
  guard let url, url.scheme == "blob",
    let inner = URL(string: String(url.absoluteString.dropFirst("blob:".count)))
  else { return false }
  return inner.scheme == origin.scheme && inner.host == origin.host
}

private func storeKey() throws -> Data {
  let match: [String: Any] = [
    kSecClass as String: kSecClassGenericPassword,
    kSecAttrService as String: "com.offlineprotocol.offlinesuite.mac",
    kSecAttrAccount as String: "mac-store-v1",
  ]
  var query = match
  query[kSecReturnData as String] = true
  var item: CFTypeRef?
  let status = SecItemCopyMatching(query as CFDictionary, &item)
  if status == errSecSuccess, let key = item as? Data, key.count == 32 { return key }
  guard status == errSecItemNotFound else {
    throw NSError(domain: NSOSStatusErrorDomain, code: Int(status))
  }
  var key = Data(count: 32)
  let result = key.withUnsafeMutableBytes {
    SecRandomCopyBytes(kSecRandomDefault, 32, $0.baseAddress!)
  }
  guard result == errSecSuccess else {
    throw NSError(domain: NSOSStatusErrorDomain, code: Int(result))
  }
  var entry = match
  entry[kSecValueData as String] = key
  let added = SecItemAdd(entry as CFDictionary, nil)
  guard added == errSecSuccess else {
    throw NSError(domain: NSOSStatusErrorDomain, code: Int(added))
  }
  return key
}

// Only bundled application resources are served. No HTTP server, file:// access or remote navigation.
final class BundleFiles: NSObject, WKURLSchemeHandler {
  let folder = resources.appendingPathComponent("UI", isDirectory: true)
  func webView(_ view: WKWebView, start task: WKURLSchemeTask) {
    guard let url = task.request.url, url.host == origin.host, url.path.hasPrefix("/"),
      let target = URL(string: String(url.path.dropFirst()), relativeTo: folder)?
        .standardizedFileURL,
      target.isFileURL, target.resolvingSymlinksInPath().path.hasPrefix(folder.path + "/"),
      let data = try? Data(contentsOf: target)
    else {
      task.didFailWithError(URLError(.fileDoesNotExist))
      return
    }
    let mime =
      target.pathExtension == "js"
      ? "text/javascript"
      : UTType(filenameExtension: target.pathExtension)?.preferredMIMEType
        ?? "application/octet-stream"
    let headers = [
      "Content-Type": mime,
      "Access-Control-Allow-Origin": "*",
      "Content-Security-Policy":
        "default-src 'self' suite:; script-src 'self' suite:; style-src 'self' 'unsafe-inline' suite:; img-src 'self' suite: data: blob:; connect-src 'none'; object-src 'none'; frame-src blob:; base-uri 'none'; form-action 'none'",
    ]
    task.didReceive(
      HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: headers)!)
    task.didReceive(data)
    task.didFinish()
  }
  func webView(_ view: WKWebView, stop task: WKURLSchemeTask) {}
}

typealias Reply = (Any?, String?) -> Void

// Apple's on-device model for the AI app (apps/ai). The page calls `aiStatus`
// and `aiGenerate`; the AI worker in clients/macos/runtime.ts uses them to
// answer requests from every linked device. Nothing leaves the Mac. Errors
// reply as "<code>: <message>" with code context, guardrail, unavailable or
// other, which apps/ai/shared/worker.ts maps to what the person sees.
enum Assistant {
  static let label = "Apple on-device model"

  /// Handles an AI bridge method and returns true, or returns false for any other method.
  static func handle(_ method: String, _ args: [Any], reply: @escaping Reply) -> Bool {
    switch method {
    case "aiStatus":
      reply(status(), nil)
    case "aiGenerate":
      guard args.count == 2, let instructions = args[0] as? String, let prompt = args[1] as? String,
        instructions.utf8.count <= 4096, prompt.utf8.count <= 32 * 1024
      else {
        reply(nil, "other: Invalid request")
        return true
      }
      generate(instructions, prompt, reply)
    default:
      return false
    }
    return true
  }

  static func status() -> [String: Any] {
    #if canImport(FoundationModels)
      if #available(macOS 26.0, *) {
        switch SystemLanguageModel.default.availability {
        case .available:
          return ["available": true, "reason": "", "model": label]
        case .unavailable(let why):
          let reason: String
          switch why {
          case .deviceNotEligible: reason = "This Mac does not support Apple Intelligence."
          case .appleIntelligenceNotEnabled:
            reason = "Apple Intelligence is turned off in System Settings."
          case .modelNotReady: reason = "The model is still preparing. Try again soon."
          @unknown default: reason = "The model is unavailable."
          }
          return ["available": false, "reason": reason, "model": label]
        @unknown default:
          return ["available": false, "reason": "The model is unavailable.", "model": label]
        }
      }
    #endif
    return ["available": false, "reason": "The on-device model needs macOS 26 or later.", "model": label]
  }

  static func generate(_ instructions: String, _ prompt: String, _ reply: @escaping Reply) {
    #if canImport(FoundationModels)
      if #available(macOS 26.0, *) {
        // Keeps App Nap from slowing a request while the window is closed.
        let activity = ProcessInfo.processInfo.beginActivity(
          options: .userInitiated, reason: "Answering an AI request")
        Task {
          var text: String?
          var failure: String?
          do {
            let session = LanguageModelSession(instructions: instructions)
            let response = try await session.respond(
              to: prompt, options: GenerationOptions(temperature: 0.3, maximumResponseTokens: 800))
            text = response.content
          } catch {
            failure = "\(code(for: error)): \(error.localizedDescription)"
          }
          ProcessInfo.processInfo.endActivity(activity)
          let (result, problem) = (text, failure)
          await MainActor.run { reply(result, problem) }
        }
        return
      }
    #endif
    reply(nil, "unavailable: The on-device model needs macOS 26 or later.")
  }

  #if canImport(FoundationModels)
    /// macOS 27 throws LanguageModelError; macOS 26 throws the older GenerationError.
    @available(macOS 26.0, *)
    static func code(for error: Error) -> String {
      if #available(macOS 27.0, *), let e = error as? LanguageModelError {
        switch e {
        case .contextSizeExceeded: return "context"
        case .guardrailViolation, .refusal: return "guardrail"
        default: return "other"
        }
      }
      if let e = error as? LanguageModelSession.GenerationError {
        switch e {
        case .exceededContextWindowSize: return "context"
        case .guardrailViolation, .refusal: return "guardrail"
        case .assetsUnavailable: return "unavailable"
        default: return "other"
        }
      }
      return "other"
    }
  #endif
}

// Device location for Maps' live location (apps/maps). WKWebView on macOS has
// no public way to grant `navigator.geolocation`, so the host serves it from
// Core Location: `Location.script` replaces the page's geolocation object with
// one that calls `locationStart`/`locationStop` here and receives positions as
// `suite-location` events. macOS asks once (TCC) with the usage text in
// Info.plist. Updates run only while the page has a watcher.
final class Location: NSObject, CLLocationManagerDelegate {
  weak var view: WKWebView?
  private var manager: CLLocationManager?
  private var watching = false

  static let script = """
    (() => {
      const bridge = window.webkit?.messageHandlers?.suite;
      if (!bridge) return;
      const watchers = new Map();
      let next = 1, last = null;
      const fault = (code, message) => ({ code, message, PERMISSION_DENIED: 1, POSITION_UNAVAILABLE: 2, TIMEOUT: 3 });
      const position = (d) => ({ timestamp: d.at, coords: { latitude: d.lat, longitude: d.lon, accuracy: d.acc,
        altitude: null, altitudeAccuracy: null, heading: null, speed: null } });
      const call = (method) => bridge.postMessage({ method, args: [] }).catch(() => {});
      addEventListener('suite-location', (e) => {
        const d = e.detail;
        last = d.error ? null : d;
        for (const w of [...watchers.values()]) d.error ? w.fail?.(fault(d.error, d.message)) : w.ok(position(d));
      });
      const geolocation = {
        watchPosition(ok, fail) {
          const id = next++;
          watchers.set(id, { ok, fail });
          if (watchers.size === 1) call('locationStart');
          else if (last) setTimeout(() => watchers.has(id) && ok(position(last)), 0);
          return id;
        },
        clearWatch(id) {
          if (watchers.delete(id) && !watchers.size) { last = null; call('locationStop'); }
        },
        getCurrentPosition(ok, fail) {
          const id = geolocation.watchPosition(
            (p) => { geolocation.clearWatch(id); ok(p); },
            (e) => { geolocation.clearWatch(id); fail?.(e); });
        },
      };
      Object.defineProperty(Navigator.prototype, 'geolocation', { configurable: true, get: () => geolocation });
    })();
    """

  /// Handles a location bridge method and returns true, or returns false for any other method.
  func handle(_ method: String, reply: Reply) -> Bool {
    switch method {
    case "locationStart": start()
    case "locationStop": stop()
    default: return false
    }
    reply(NSNull(), nil)
    return true
  }

  func start() {
    watching = true
    guard CLLocationManager.locationServicesEnabled() else {
      send(error: 2, "Location Services are off in System Settings.")
      return
    }
    let manager = self.manager ?? CLLocationManager()
    self.manager = manager
    manager.delegate = self
    manager.desiredAccuracy = kCLLocationAccuracyBest
    apply(manager)
  }

  func stop() {
    watching = false
    manager?.stopUpdatingLocation()
  }

  private func apply(_ manager: CLLocationManager) {
    guard watching else { return }
    switch manager.authorizationStatus {
    case .notDetermined: manager.requestWhenInUseAuthorization()
    case .denied, .restricted:
      manager.stopUpdatingLocation()
      send(error: 1, "Location access is off for Offline Suite in System Settings.")
    default: manager.startUpdatingLocation()
    }
  }

  func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) { apply(manager) }

  func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
    guard watching, let fix = locations.last, fix.horizontalAccuracy >= 0 else { return }
    send([
      "lat": fix.coordinate.latitude, "lon": fix.coordinate.longitude, "acc": fix.horizontalAccuracy,
      "at": fix.timestamp.timeIntervalSince1970 * 1000,
    ])
  }

  func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) {
    guard watching else { return }
    switch (error as? CLError)?.code {
    case .locationUnknown: return  // Transient: Core Location keeps trying.
    case .denied: send(error: 1, "Location access is off for Offline Suite in System Settings.")
    default: send(error: 2, "This Mac has no position right now.")
    }
  }

  private func send(error code: Int, _ message: String) { send(["error": code, "message": message]) }
  private func send(_ detail: [String: Any]) {
    view?.callAsyncJavaScript(
      "window.dispatchEvent(new CustomEvent('suite-location',{detail:detail}))",
      arguments: ["detail": detail], in: nil, in: .page, completionHandler: nil)
  }
}

final class Bridge: NSObject, WKScriptMessageHandlerWithReply {
  weak var view: WKWebView?
  let location = Location()
  private let child = Process()
  private let input = Pipe()
  private let output = Pipe()
  private let writer = DispatchQueue(label: "suite.engine.writer")
  private var serial = 0
  private var pending = [Int: Reply]()
  private var closed = false
  private var shutdown: (() -> Void)?

  func start(root: URL, key: Data) throws {
    child.executableURL = resources.appendingPathComponent("Engine/SuiteEngine")
    child.standardInput = input
    child.standardOutput = output
    child.standardError = FileHandle.nullDevice
    child.terminationHandler = { [weak self] _ in DispatchQueue.main.async { self?.ended() } }
    try child.run()
    let config: [String: String] = ["root": root.path, "key": key.base64EncodedString()]
    try send(config)
    DispatchQueue.global(qos: .userInitiated).async { [weak self] in
      guard let handle = self?.output.fileHandleForReading else { return }
      var buffer = Data()
      while true {
        let bytes = handle.availableData
        if bytes.isEmpty { break }
        buffer.append(bytes)
        while let end = buffer.firstIndex(of: 10) {
          let frame = buffer[..<end]
          if let msg = try? JSONSerialization.jsonObject(with: frame) as? [String: Any] {
            DispatchQueue.main.async { self?.receive(msg) }
          }
          buffer.removeSubrange(...end)
        }
      }
    }
  }

  private func send(_ frame: [String: Any]) throws {
    var data = try JSONSerialization.data(withJSONObject: frame)
    data.append(10)
    let packet = data
    writer.async { [weak self] in
      do { try self?.input.fileHandleForWriting.write(contentsOf: packet) } catch {
        DispatchQueue.main.async { self?.ended() }
      }
    }
  }

  func userContentController(
    _ controller: WKUserContentController,
    didReceive message: WKScriptMessage, replyHandler reply: @escaping Reply
  ) {
    guard message.frameInfo.isMainFrame, message.frameInfo.request.url?.host == origin.host,
      message.frameInfo.request.url?.scheme == origin.scheme,
      let body = message.body as? [String: Any], let method = body["method"] as? String,
      let args = body["args"] as? [Any], !closed
    else {
      reply(nil, "Unavailable")
      return
    }
    if method == "copy", let code = args.first as? String, code.hasPrefix("oplink1.") {
      let board = NSPasteboard.general
      board.clearContents()
      board.setString(code, forType: .string)
      let version = board.changeCount
      DispatchQueue.main.asyncAfter(deadline: .now() + 120) {
        if board.changeCount == version { board.clearContents() }
      }
      reply(NSNull(), nil)
      return
    }
    if Assistant.handle(method, args, reply: reply) { return }
    if location.handle(method, reply: reply) { return }
    serial += 1
    let id = serial
    pending[id] = reply
    do { try send(["id": id, "method": method, "args": args]) } catch {
      pending.removeValue(forKey: id)?(nil, "Invalid request")
    }
  }

  private func receive(_ packet: [String: Any]) {
    if let event = packet["event"] as? [String: Any] {
      view?.callAsyncJavaScript(
        "window.dispatchEvent(new CustomEvent('sdk-event',{detail:detail}))",
        arguments: ["detail": event], in: nil, in: .page, completionHandler: nil)
    } else if let id = packet["id"] as? Int, let callback = pending.removeValue(forKey: id) {
      callback(packet["result"], packet["error"] as? String)
    }
  }

  private func ended() {
    closed = true
    let waiting = pending.values
    pending.removeAll()
    for reply in waiting { reply(nil, "Engine stopped") }
    if let done = shutdown {
      shutdown = nil
      done()
    } else {
      receive(["event": ["type": "fatal"]])
    }
  }

  func stop(_ done: @escaping () -> Void) {
    guard child.isRunning else {
      done()
      return
    }
    shutdown = done
    closed = true
    writer.async { try? self.input.fileHandleForWriting.close() }
    DispatchQueue.main.asyncAfter(deadline: .now() + 6) {
      if self.child.isRunning { self.child.terminate() }
    }
  }
}

// Pages save files with `<a download>` on blob URLs (Mail, Drive). WKWebView
// drops those unless the navigation becomes a WKDownload with a delegate.
// Files go to ~/Downloads under a name that never replaces an existing file.
final class Downloads: NSObject, WKDownloadDelegate {
  var folder: URL? = FileManager.default.urls(for: .downloadsDirectory, in: .userDomainMask).first
  var finished: ((URL?) -> Void)?
  private var targets = [ObjectIdentifier: URL]()

  static func safeName(_ suggested: String) -> String {
    let base = (suggested as NSString).lastPathComponent
      .components(separatedBy: CharacterSet(charactersIn: "/:\\").union(.controlCharacters))
      .joined(separator: "-")
      .trimmingCharacters(in: .whitespacesAndNewlines.union(CharacterSet(charactersIn: ".")))
    return base.isEmpty ? "Download" : String(base.prefix(200))
  }

  static func unique(_ name: String, in folder: URL, reserved: Set<URL> = []) -> URL {
    let stem = (name as NSString).deletingPathExtension
    let ext = (name as NSString).pathExtension
    var candidate = folder.appendingPathComponent(name)
    var n = 2
    while FileManager.default.fileExists(atPath: candidate.path) || reserved.contains(candidate) {
      let numbered = "\(stem.isEmpty ? "Download" : stem) \(n)"
      candidate = folder.appendingPathComponent(ext.isEmpty ? numbered : numbered + "." + ext)
      n += 1
    }
    return candidate
  }

  func download(
    _ download: WKDownload, decideDestinationUsing response: URLResponse,
    suggestedFilename: String, completionHandler: @escaping (URL?) -> Void
  ) {
    guard let folder else {
      completionHandler(nil)
      return
    }
    try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    // Skips names taken on disk or by a download still in progress. WebKit fails
    // rather than overwrite if a file appears at this path meanwhile.
    let target = Downloads.unique(
      Downloads.safeName(suggestedFilename), in: folder, reserved: Set(targets.values))
    targets[ObjectIdentifier(download)] = target
    completionHandler(target)
  }

  func downloadDidFinish(_ download: WKDownload) {
    let target = targets.removeValue(forKey: ObjectIdentifier(download))
    if let target {
      // Bounces the Downloads stack in the Dock, as browsers do.
      DistributedNotificationCenter.default().post(
        name: .init("com.apple.DownloadFileFinished"), object: target.path)
    }
    finished?(target)
  }

  func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
    let target = targets.removeValue(forKey: ObjectIdentifier(download))
    if let finished {
      finished(nil)
      return
    }
    let alert = NSAlert()
    alert.messageText = "Offline Suite could not save \(target?.lastPathComponent ?? "the file")."
    alert.informativeText = error.localizedDescription
    alert.runModal()
  }
}

final class Host: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKUIDelegate {
  let bridge = Bridge()
  let downloads = Downloads()
  let smoke = CommandLine.arguments.contains("--smoke-test")
  var window: NSWindow!
  var web: WKWebView!
  var testRoot: URL?

  func applicationDidFinishLaunching(_ notification: Notification) {
    let menu = NSMenu()
    func group(_ name: String, _ items: [(String, Selector, String)]) {
      let item = NSMenuItem()
      let submenu = NSMenu(title: name)
      for (title, selector, key) in items {
        let command = submenu.addItem(withTitle: title, action: selector, keyEquivalent: key)
        if self.responds(to: selector) { command.target = self }
      }
      item.submenu = submenu
      menu.addItem(item)
    }
    group(
      "Offline Suite",
      [
        ("About Offline Suite", #selector(NSApplication.orderFrontStandardAboutPanel(_:)), ""),
        ("Hide Offline Suite", #selector(NSApplication.hide(_:)), "h"),
        ("Quit Offline Suite", #selector(NSApplication.terminate(_:)), "q"),
      ])
    group(
      "Workspace",
      [
        ("Show Workspace", #selector(show), "1"), ("Devices…", #selector(devices), "d"),
        ("Close Window", #selector(NSWindow.performClose(_:)), "w"),
      ])
    group(
      "Edit",
      [
        ("Undo", Selector(("undo:")), "z"), ("Redo", Selector(("redo:")), "Z"),
        ("Cut", #selector(NSText.cut(_:)), "x"), ("Copy", #selector(NSText.copy(_:)), "c"),
        ("Paste", #selector(NSText.paste(_:)), "v"),
        ("Select All", #selector(NSText.selectAll(_:)), "a"),
        ("Find an App", #selector(search), "f"),
      ])
    NSApp.mainMenu = menu
    let configuration = WKWebViewConfiguration()
    configuration.setURLSchemeHandler(BundleFiles(), forURLScheme: "suite")
    configuration.userContentController.addScriptMessageHandler(
      bridge, contentWorld: .page, name: "suite")
    configuration.userContentController.addUserScript(
      WKUserScript(
        source: Location.script, injectionTime: .atDocumentStart, forMainFrameOnly: true,
        in: .page))
    configuration.preferences.javaScriptCanOpenWindowsAutomatically = false
    // Slides' audience view calls requestFullscreen.
    configuration.preferences.isElementFullscreenEnabled = true
    // The AI worker runs in the page and answers phone requests while the window is closed.
    configuration.preferences.inactiveSchedulingPolicy = .none
    // Meet plays the other side's audio and video as soon as a call connects.
    configuration.mediaTypesRequiringUserActionForPlayback = []
    web = WKWebView(frame: .zero, configuration: configuration)
    web.navigationDelegate = self
    web.uiDelegate = self
    bridge.view = web
    bridge.location.view = web
    window = NSWindow(
      contentRect: NSRect(x: 0, y: 0, width: 1160, height: 830),
      styleMask: [.titled, .closable, .resizable, .miniaturizable], backing: .buffered, defer: false
    )
    window.title = "Offline Suite"
    window.contentMinSize = NSSize(width: 760, height: 560)
    window.isReleasedWhenClosed = false
    window.collectionBehavior.insert(.fullScreenPrimary)
    window.contentView = web
    window.center()
    if !smoke { window.setFrameAutosaveName("Workspace") }
    show()
    do {
      let root: URL
      let key: Data
      if smoke {
        root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        key = Data((0..<32).map { _ in UInt8.random(in: 0...255) })
        testRoot = root
        downloads.folder = root.appendingPathComponent("Downloads", isDirectory: true)
      } else {
        root = try FileManager.default.url(
          for: .applicationSupportDirectory, in: .userDomainMask,
          appropriateFor: nil, create: true
        ).appendingPathComponent("Offline Suite")
        key = try storeKey()
      }
      try bridge.start(root: root, key: key)
      web.load(URLRequest(url: origin))
    } catch {
      if smoke { exit(1) }
      let alert = NSAlert(error: error)
      alert.messageText = "Offline Suite could not start its local engine."
      alert.runModal()
      NSApp.terminate(nil)
    }
    if smoke { DispatchQueue.main.asyncAfter(deadline: .now() + 45) { exit(2) } }
  }

  @objc func show() {
    window.makeKeyAndOrderFront(nil)
    NSApp.activate(ignoringOtherApps: true)
  }
  @objc func devices() {
    show()
    web.evaluateJavaScript("window.dispatchEvent(new Event('show-devices'))")
  }
  @objc func search() {
    show()
    web.evaluateJavaScript("document.querySelector('[type=search]')?.focus()")
  }
  func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows: Bool) -> Bool {
    show()
    return true
  }
  func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
    bridge.stop { [self] in
      if let url = testRoot { try? FileManager.default.removeItem(at: url) }
      DispatchQueue.main.async { NSApp.reply(toApplicationShouldTerminate: true) }
    }
    return .terminateLater
  }
  func webView(
    _ view: WKWebView, decidePolicyFor action: WKNavigationAction,
    decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
  ) {
    if action.shouldPerformDownload, action.sourceFrame.request.url?.host == origin.host,
      let scheme = action.request.url?.scheme, scheme == "blob" || scheme == "data"
    {
      decisionHandler(.download)
      return
    }
    // Drive's PDF preview: an iframe showing a blob URL the bundled page made.
    // Only the app page may start it, only into a subframe, and only for its
    // own blobs. Every other navigation stays blocked.
    if let target = action.targetFrame, !target.isMainFrame, isAppBlob(action.request.url),
      action.sourceFrame.isMainFrame, action.sourceFrame.request.url?.host == origin.host,
      action.sourceFrame.request.url?.scheme == origin.scheme
    {
      decisionHandler(.allow)
      return
    }
    decisionHandler(
      action.request.url == origin && action.targetFrame?.isMainFrame == true ? .allow : .cancel)
  }
  func webView(
    _ view: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload
  ) {
    download.delegate = downloads
  }
  func webViewWebContentProcessDidTerminate(_ view: WKWebView) {
    bridge.location.stop()
    view.reload()
  }
  // Meet's calls (apps/meet): the bundled page may use the camera and microphone
  // without a second WebKit prompt. macOS still asks once per app (TCC), using
  // the usage strings in Info.plist, and the page releases both when a call ends.
  func webView(
    _ view: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin,
    initiatedByFrame frame: WKFrameInfo, type: WKMediaCaptureType,
    decisionHandler: @escaping (WKPermissionDecision) -> Void
  ) {
    let bundled = origin.protocol == "suite" && origin.host == "app" && frame.isMainFrame
    decisionHandler(bundled ? .grant : .deny)
  }
  func webView(
    _ view: WKWebView, runJavaScriptConfirmPanelWithMessage message: String,
    initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void
  ) {
    let alert = NSAlert()
    alert.messageText = message
    alert.addButton(withTitle: "Remove Device")
    alert.addButton(withTitle: "Cancel")
    alert.beginSheetModal(for: window) { completionHandler($0 == .alertFirstButtonReturn) }
  }
  func webView(
    _ view: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters,
    initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void
  ) {
    let panel = NSOpenPanel()
    panel.allowsMultipleSelection = parameters.allowsMultipleSelection
    panel.beginSheetModal(for: window) { completionHandler($0 == .OK ? panel.urls : nil) }
  }
  func webView(_ view: WKWebView, didFinish navigation: WKNavigation!) {
    guard smoke else { return }
    // Two downloads with the same name must land as two files, the second renamed.
    // A third comes from an anchor never added to the page (Mail's Open).
    let expected = "Offline Suite download 🌍"
    var saved = [URL?]()
    var page: [String: Any]?
    var pdfDrawn: Bool?
    func finish() {
      guard let page, let pdfDrawn, saved.count == 3 else { return }
      let files = saved.compactMap { $0 }
      let names = Set(files.map(\.lastPathComponent))
      let contents = files.compactMap { try? String(contentsOf: $0, encoding: .utf8) }
      if page["tiles"] as? Int == 17, page["fullscreen"] as? Bool == true,
        page["media"] as? Bool == true, page["rtc"] as? Bool == true,
        page["pdfFrame"] as? Bool == true, page["frameBlocked"] as? Bool == true, pdfDrawn,
        page["location"] as? Bool == true,
        names == ["smoke check.txt", "smoke check 2.txt", "mail open.txt"],
        contents == [expected, expected, expected]
      {
        print(
          "PASS native workspace, SDK save, QR, 17 launcher entries, element full screen, blob downloads without overwrite (attached and detached anchors), a blob PDF drawn in an iframe with other frames blocked, the Core Location bridge, media capture API and a WebRTC loopback without ICE servers"
        )
        NSApp.terminate(nil)
      } else {
        print("Smoke failure", page, "pdf drawn:", pdfDrawn, names.sorted(), contents.count)
        exit(1)
      }
    }
    downloads.finished = { url in
      saved.append(url)
      finish()
    }
    // The PDF page is solid red, so a drawn preview turns most of the frame red.
    func checkPDF(_ rect: CGRect, tries: Int) {
      let config = WKSnapshotConfiguration()
      config.rect = rect
      view.takeSnapshot(with: config) { image, _ in
        let red = image.map(Host.redShare) ?? 0
        if red > 0.25 || tries <= 0 {
          pdfDrawn = red > 0.25
          finish()
        } else {
          DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { checkPDF(rect, tries: tries - 1) }
        }
      }
    }
    view.callAsyncJavaScript(
      """
        async function until(check) {
          for(let i=0;i<300;i++){ if(check())return; await new Promise(resolve=>setTimeout(resolve,75)) }
          throw Error('timed out')
        }
        const button = label=>Array.from(document.querySelectorAll('button')).find(b=>b.textContent===label);
        await until(()=>button('Create workspace'));
        button('Create workspace').click();
        await until(()=>document.querySelector('textarea:enabled'));
        const pad=document.querySelector('textarea');
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(pad,'Native test 🌍');
        pad.dispatchEvent(new Event('input',{bubbles:true}));
        await until(()=>button('Save')&&!button('Save').disabled);
        button('Save').click();
        await until(()=>document.body.innerText.includes('Saved locally'));
        document.querySelector('.connection').click();
        await until(()=>button('Create link code'));
        button('Create link code').click();
        await until(()=>document.querySelector('.qr svg'));
        const url=URL.createObjectURL(new Blob([expected],{type:'text/plain'}));
        for(let i=0;i<2;i++){
          const a=document.createElement('a');
          a.href=url; a.download='smoke check.txt';
          document.body.append(a); a.click(); a.remove();
          await new Promise(resolve=>setTimeout(resolve,300));
        }
        // Meet: the bundled page is a secure context with capture available (not
        // called, so no permission prompt), and WebRTC connects under the page's
        // CSP with host candidates only.
        const media = isSecureContext && !!navigator.mediaDevices?.getUserMedia;
        const a=new RTCPeerConnection({iceServers:[]}), b=new RTCPeerConnection({iceServers:[]});
        a.onicecandidate=e=>e.candidate&&b.addIceCandidate(e.candidate);
        b.onicecandidate=e=>e.candidate&&a.addIceCandidate(e.candidate);
        const channel=a.createDataChannel('smoke');
        a.addTransceiver('audio',{direction:'sendrecv'}); a.addTransceiver('video',{direction:'sendrecv'});
        await a.setLocalDescription(await a.createOffer()); await b.setRemoteDescription(a.localDescription);
        await b.setLocalDescription(await b.createAnswer()); await a.setRemoteDescription(b.localDescription);
        const rtc=await new Promise(resolve=>{ channel.onopen=()=>resolve(true); setTimeout(()=>resolve(false),8000) });
        a.close(); b.close();
        // Mail's Open: an anchor that is never added to the document still downloads.
        { const d=document.createElement('a'); d.href=url; d.download='mail open.txt'; d.click(); }
        // Drive's preview: a blob PDF loads in an iframe; a frame of anything else stays blocked.
        const soon = async (check, ms) => { for (let t=0; t<ms; t+=50) { if (check()) return true; await new Promise(r=>setTimeout(r,50)) } return check() };
        const urlOf = f => { try { return f.contentDocument?.URL ?? '' } catch { return '' } };
        const objs=['<</Type/Catalog/Pages 2 0 R>>','<</Type/Pages/Kids[3 0 R]/Count 1>>','<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 300]/Contents 4 0 R>>'];
        const ink='1 0 0 rg 0 0 300 300 re f';
        objs.push(`<</Length ${ink.length}>>\\nstream\\n${ink}\\nendstream`);
        let pdf='%PDF-1.4\\n'; const offsets=[];
        objs.forEach((o,i)=>{ offsets.push(pdf.length); pdf+=`${i+1} 0 obj\\n${o}\\nendobj\\n` });
        const xref=pdf.length;
        pdf+=`xref\\n0 ${objs.length+1}\\n0000000000 65535 f \\n`+offsets.map(o=>String(o).padStart(10,'0')+' 00000 n \\n').join('')+`trailer\\n<</Size ${objs.length+1}/Root 1 0 R>>\\nstartxref\\n${xref}\\n%%EOF\\n`;
        const pdfUrl=URL.createObjectURL(new Blob([pdf],{type:'application/pdf'}));
        const frame=document.createElement('iframe');
        frame.style.cssText='position:fixed;left:40px;top:40px;width:420px;height:420px;border:0;z-index:2147483647;background:#fff';
        document.body.append(frame);
        frame.src=pdfUrl;
        const pdfFrame=await soon(()=>urlOf(frame)===pdfUrl, 8000);
        const other=document.createElement('iframe');
        document.body.append(other);
        other.src='suite://app/index.html';
        await new Promise(r=>setTimeout(r,800));
        const frameBlocked=urlOf(other)!=='suite://app/index.html';
        other.remove();
        // Maps: geolocation comes from the host's Core Location bridge. Stopping
        // checks the round trip without asking for permission.
        const location=!(navigator.geolocation instanceof Geolocation) && typeof navigator.geolocation.watchPosition==='function'
          && (await window.webkit.messageHandlers.suite.postMessage({method:'locationStop',args:[]}))===null;
        const box=frame.getBoundingClientRect();
        return { tiles: document.querySelectorAll('.tile').length, fullscreen: document.fullscreenEnabled, media, rtc,
          pdfFrame, frameBlocked, location, pdfRect: [box.x+60, box.y+60, box.width-120, box.height-120] };
      """, arguments: ["expected": expected], in: nil, in: .page
    ) { result in
      if case .success(let value as [String: Any]) = result {
        page = value
        if let r = value["pdfRect"] as? [Double], r.count == 4 {
          DispatchQueue.main.asyncAfter(deadline: .now() + 1) {
            checkPDF(CGRect(x: r[0], y: r[1], width: r[2], height: r[3]), tries: 12)
          }
        } else {
          pdfDrawn = false
          finish()
        }
      } else {
        view.evaluateJavaScript("document.body.innerText.slice(0,400)") { text, _ in
          print("Smoke failure", text ?? "page unavailable")
          exit(1)
        }
      }
    }
  }
}

extension Host {
  /// The share of clearly red pixels in a snapshot, sampled every fourth pixel. WebKit
  /// draws the PDF's pure red a little darker, about 0.67 in sRGB.
  static func redShare(_ image: NSImage) -> Double {
    guard let cg = image.cgImage(forProposedRect: nil, context: nil, hints: nil) else { return 0 }
    let bitmap = NSBitmapImageRep(cgImage: cg)
    var red = 0
    var total = 0
    for y in stride(from: 0, to: bitmap.pixelsHigh, by: 4) {
      for x in stride(from: 0, to: bitmap.pixelsWide, by: 4) {
        guard let c = bitmap.colorAt(x: x, y: y)?.usingColorSpace(.sRGB) else { continue }
        total += 1
        if c.redComponent > 0.45, c.greenComponent < c.redComponent / 3, c.blueComponent < c.redComponent / 3 {
          red += 1
        }
      }
    }
    return total == 0 ? 0 : Double(red) / Double(total)
  }
}

let app = NSApplication.shared
let host = Host()
app.setActivationPolicy(.regular)
app.delegate = host
app.run()
