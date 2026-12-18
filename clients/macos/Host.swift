import AppKit
#if canImport(FoundationModels)
  import FoundationModels
#endif
import Security
import UniformTypeIdentifiers
import WebKit

private let origin = URL(string: "suite://app/index.html")!
private let resources = Bundle.main.resourceURL!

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
        "default-src 'self' suite:; script-src 'self' suite:; style-src 'self' 'unsafe-inline' suite:; img-src 'self' suite: data: blob:; connect-src 'none'; object-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'",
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

final class Bridge: NSObject, WKScriptMessageHandlerWithReply {
  weak var view: WKWebView?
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
    decisionHandler(
      action.request.url == origin && action.targetFrame?.isMainFrame == true ? .allow : .cancel)
  }
  func webView(
    _ view: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload
  ) {
    download.delegate = downloads
  }
  func webViewWebContentProcessDidTerminate(_ view: WKWebView) { view.reload() }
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
    let expected = "Offline Suite download 🌍"
    var saved = [URL?]()
    var page: [String: Any]?
    func finish() {
      guard let page, saved.count == 2 else { return }
      let files = saved.compactMap { $0 }
      let names = Set(files.map(\.lastPathComponent))
      let contents = files.compactMap { try? String(contentsOf: $0, encoding: .utf8) }
      if page["tiles"] as? Int == 17, page["fullscreen"] as? Bool == true,
        page["media"] as? Bool == true, page["rtc"] as? Bool == true,
        names == ["smoke check.txt", "smoke check 2.txt"], contents == [expected, expected]
      {
        print(
          "PASS native workspace, SDK save, QR, 17 launcher entries, element full screen, blob downloads without overwrite, media capture API and a WebRTC loopback without ICE servers"
        )
        NSApp.terminate(nil)
      } else {
        print("Smoke failure", page, names.sorted(), contents.count)
        exit(1)
      }
    }
    downloads.finished = { url in
      saved.append(url)
      finish()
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
        return { tiles: document.querySelectorAll('.tile').length, fullscreen: document.fullscreenEnabled, media, rtc };
      """, arguments: ["expected": expected], in: nil, in: .page
    ) { result in
      if case .success(let value as [String: Any]) = result {
        page = value
        finish()
      } else {
        view.evaluateJavaScript("document.body.innerText.slice(0,400)") { text, _ in
          print("Smoke failure", text ?? "page unavailable")
          exit(1)
        }
      }
    }
  }
}

let app = NSApplication.shared
let host = Host()
app.setActivationPolicy(.regular)
app.delegate = host
app.run()
