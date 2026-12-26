import AppKit
import CryptoKit
import IOKit.pwr_mgt
import JavaScriptCore
import Network
import WebKit

// The window, the disk, the network and the security chip. What the app decides lives in src/main (mac/core.ts starts it).

struct Failure: Error { let code: String }

// MARK: - Keeping secrets

/// Encrypts with a key made inside this Mac's security chip. The chip never gives the key out and nothing is asked:
/// a copied file is useless on another computer. Macs without the chip keep the key in the Keychain instead.
final class Sealer {
    private let keyFile: URL
    init(folder: URL) { keyFile = folder.appendingPathComponent("key.bin") }

    private static let mark = Data("LS1".utf8), plainMark = Data("LK1".utf8)

    private func chipKey(make: Bool) throws -> SecureEnclave.P256.KeyAgreement.PrivateKey {
        if let saved = try? Data(contentsOf: keyFile), let key = try? SecureEnclave.P256.KeyAgreement.PrivateKey(dataRepresentation: saved) { return key }
        guard make else { throw Failure(code: "LOCKED") }
        let key = try SecureEnclave.P256.KeyAgreement.PrivateKey()
        try FileManager.default.createDirectory(at: keyFile.deletingLastPathComponent(), withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        try writePrivate(key.dataRepresentation, to: keyFile, replace: true)
        return key
    }
    private func derive(_ secret: SharedSecret, _ sender: Data) -> SymmetricKey {
        secret.hkdfDerivedSymmetricKey(using: SHA256.self, salt: sender, sharedInfo: Data("ListSubscribe".utf8), outputByteCount: 32)
    }
    func seal(_ text: Data) throws -> Data {
        guard SecureEnclave.isAvailable else { return Self.plainMark + (try AES.GCM.seal(text, using: keychainKey(make: true)).combined!) }
        let once = P256.KeyAgreement.PrivateKey(), sender = once.publicKey.x963Representation
        let shared = try once.sharedSecretFromKeyAgreement(with: chipKey(make: true).publicKey)
        return Self.mark + sender + (try AES.GCM.seal(text, using: derive(shared, sender)).combined!)
    }
    func unseal(_ data: Data) throws -> Data {
        let body = Data(data.dropFirst(3))
        if data.starts(with: Self.plainMark) { return try AES.GCM.open(.init(combined: body), using: keychainKey(make: false)) }
        guard data.starts(with: Self.mark), body.count > 65 else { throw Failure(code: "LOCKED") }
        let sender = Data(body.prefix(65))
        let shared = try chipKey(make: false).sharedSecretFromKeyAgreement(with: .init(x963Representation: sender))
        return try AES.GCM.open(.init(combined: Data(body.dropFirst(65))), using: derive(shared, sender))
    }

    private func keychainKey(make: Bool) throws -> SymmetricKey {
        let item: [CFString: Any] = [kSecClass: kSecClassGenericPassword, kSecAttrService: "ListSubscribe", kSecAttrAccount: "files"]
        var found: CFTypeRef?
        let status = SecItemCopyMatching(item.merging([kSecReturnData: true]) { $1 } as CFDictionary, &found)
        if status == errSecSuccess, let data = found as? Data { return SymmetricKey(data: data) }
        guard make, status == errSecItemNotFound else { throw Failure(code: "LOCKED") }
        let key = SymmetricKey(size: .bits256)
        let added = SecItemAdd(item.merging([kSecValueData: key.withUnsafeBytes { Data($0) }]) { $1 } as CFDictionary, nil)
        guard added == errSecSuccess else { throw Failure(code: "LOCKED") }
        return key
    }
}

/// On disk before it returns, and readable by this user only.
func writePrivate(_ data: Data, to url: URL, replace: Bool = false) throws {
    let target = replace ? url.appendingPathExtension("tmp") : url
    if replace { try? FileManager.default.removeItem(at: target) }
    let file = Darwin.open(target.path, O_WRONLY | O_CREAT | O_EXCL, 0o600)
    guard file >= 0 else { throw Failure(code: "EIO") }
    defer { close(file) }
    let handle = FileHandle(fileDescriptor: file)
    try handle.write(contentsOf: data)
    guard fcntl(file, F_FULLFSYNC) == 0 || fsync(file) == 0 else { throw Failure(code: "EIO") }
    if replace, rename(target.path, url.path) != 0 { throw Failure(code: "EIO") }
}

// MARK: - The address Google's page returns to

final class Doorway {
    struct Visit { let connection: NWConnection; let server: Int }
    private var listeners: [Int: NWListener] = [:]
    private var visits: [Int: Visit] = [:]
    private var last = 0
    private let queue: DispatchQueue
    var arrived: (Int, Int, String) -> Void = { _, _, _ in }
    init(queue: DispatchQueue) { self.queue = queue }

    /// Only this computer can reach it, on a free port chosen by macOS.
    func open(_ done: @escaping (Result<(id: Int, port: Int), Error>) -> Void) {
        let settings = NWParameters.tcp
        settings.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
        guard let listener = try? NWListener(using: settings) else { return done(.failure(Failure(code: "EIO"))) }
        last += 1
        let id = last
        listeners[id] = listener
        var answered = false
        listener.stateUpdateHandler = { state in
            guard !answered else { return }
            switch state {
            case .ready: answered = true; done(.success((id, Int(listener.port?.rawValue ?? 0))))
            case .failed: answered = true; done(.failure(Failure(code: "EIO")))
            default: break
            }
        }
        listener.newConnectionHandler = { [weak self] connection in
            guard let self else { return }
            connection.start(queue: self.queue)
            self.queue.asyncAfter(deadline: .now() + 10) { connection.cancel() }
            self.read(connection, id, Data())
        }
        listener.start(queue: queue)
    }
    private func read(_ connection: NWConnection, _ server: Int, _ before: Data) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 16_384) { [weak self] data, _, ended, error in
            guard let self, let data, error == nil else { return connection.cancel() }
            let all = before + data
            guard let end = all.range(of: Data("\r\n\r\n".utf8)) else {
                return ended || all.count > 16_384 ? connection.cancel() : self.read(connection, server, all)
            }
            let lines = String(decoding: all[..<end.lowerBound], as: UTF8.self).components(separatedBy: "\r\n")
            let first = lines[0].split(separator: " ")
            guard first.count == 3 else { return connection.cancel() }
            var headers: [String: String] = [:]
            for line in lines.dropFirst() {
                guard let colon = line.firstIndex(of: ":") else { continue }
                headers[line[..<colon].lowercased()] = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
            }
            self.last += 1
            self.visits[self.last] = Visit(connection: connection, server: server)
            self.arrived(server, self.last, json(["method": String(first[0]), "url": String(first[1]), "headers": headers]))
        }
    }
    func answer(_ id: Int, _ status: Int, _ headers: [String: String], _ body: String) {
        guard let visit = visits.removeValue(forKey: id) else { return }
        let data = Data(body.utf8)
        var head = "HTTP/1.1 \(status) \(status == 200 ? "OK" : "Not Found")\r\ncontent-length: \(data.count)\r\n"
        for (name, value) in headers { head += "\(name): \(value)\r\n" }
        visit.connection.send(content: Data((head + "\r\n").utf8) + data, isComplete: true, completion: .contentProcessed { _ in visit.connection.cancel() })
    }
    func close(_ id: Int) { listeners.removeValue(forKey: id)?.cancel() }
}

func json(_ value: Any) -> String {
    (try? JSONSerialization.data(withJSONObject: value, options: [.fragmentsAllowed])).map { String(decoding: $0, as: UTF8.self) } ?? "null"
}

// MARK: - The rules, in macOS's own JavaScript engine

final class NoRedirects: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) { completionHandler(nil) }
}

final class Core {
    /// Everything about the rules happens on this queue, one thing at a time.
    let queue = DispatchQueue(label: "core", qos: .userInitiated)
    private let context = JSContext()!
    private var main: JSValue?
    private var timers: [Int: DispatchSourceTimer] = [:]
    private var lastTimer = 0
    private var tasks: [String: URLSessionTask] = [:]
    private let net: URLSession
    private let sealer: Sealer
    private lazy var door = Doorway(queue: queue)
    /// What only the window can do.
    var window: (_ what: String, _ args: [String: Any], _ answer: @escaping (Result<Any?, Error>) -> Void) -> Void = { _, _, done in done(.success(nil)) }

    init(sealer: Sealer) {
        self.sealer = sealer
        let settings = URLSessionConfiguration.ephemeral
        settings.httpCookieAcceptPolicy = .never
        settings.httpShouldSetCookies = false
        settings.requestCachePolicy = .reloadIgnoringLocalAndRemoteCacheData
        settings.httpAdditionalHeaders = ["User-Agent": "ListSubscribe"]
        net = URLSession(configuration: settings, delegate: NoRedirects(), delegateQueue: nil)
    }

    func start(script: String, setup: [String: Any]) {
        queue.async { [self] in
            context.exceptionHandler = { _, error in NSLog("ListSubscribe: %@", error?.toString() ?? "error") }
            let host = JSValue(newObjectIn: context)!
            let ask: @convention(block) (String, String, JSValue) -> Void = { [unowned self] what, args, answer in
                let values = (try? JSONSerialization.jsonObject(with: Data(args.utf8))) as? [String: Any] ?? [:]
                self.handle(what, values) { result in
                    self.queue.async {
                        switch result {
                        case .success(let value): answer.call(withArguments: [NSNull(), value.map(json) ?? ""])
                        case .failure(let error): answer.call(withArguments: [(error as? Failure)?.code ?? "EIO", ""])
                        }
                    }
                }
            }
            let now: @convention(block) (String, String) -> String = { [unowned self] what, text in
                switch what {
                case "uuid": return UUID().uuidString.lowercased()
                case "random":
                    var bytes = [UInt8](repeating: 0, count: Int(text) ?? 32)
                    guard SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes) == errSecSuccess else { fatalError("no random numbers") }
                    return Data(bytes).base64EncodedString()
                case "sha256": return Data(SHA256.hash(data: Data(text.utf8))).base64EncodedString()
                case "utf8": return String(decoding: Data(base64Encoded: text) ?? Data(), as: UTF8.self)
                case "stop": self.tasks[text]?.cancel(); return ""
                default: return ""
                }
            }
            let timer: @convention(block) (Double, Bool, JSValue) -> Int = { [unowned self] ms, again, run in
                self.lastTimer += 1
                let id = self.lastTimer, source = DispatchSource.makeTimerSource(queue: self.queue), wait = max(ms, 0) / 1000
                source.schedule(deadline: .now() + wait, repeating: again ? wait : .infinity)
                source.setEventHandler { if !again { self.timers.removeValue(forKey: id)?.cancel() }; run.call(withArguments: []) }
                self.timers[id] = source
                source.resume()
                return id
            }
            let clear: @convention(block) (Int) -> Void = { [unowned self] id in self.timers.removeValue(forKey: id)?.cancel() }
            let log: @convention(block) (String) -> Void = { NSLog("ListSubscribe: %@", $0) }
            for (name, block) in [("ask", ask), ("now", now), ("timer", timer), ("clear", clear), ("log", log)] as [(String, Any)] { host.setObject(block, forKeyedSubscript: name as NSString) }
            context.setObject(host, forKeyedSubscript: "host" as NSString)
            context.evaluateScript(script)
            main = context.objectForKeyedSubscript("start").call(withArguments: [setup])
            door.arrived = { [unowned self] server, id, request in _ = self.main?.invokeMethod("arrived", withArguments: [server, id, request]) }
        }
    }

    func command(_ name: String, _ args: String, _ done: @escaping (String) -> Void) {
        queue.async { [self] in
            let answer: @convention(block) (String) -> Void = { done($0) }
            guard let main, !main.isUndefined else { return done(#"{"ok":false,"code":"busy"}"#) }
            _ = main.invokeMethod("command", withArguments: [name, args, JSValue(object: answer, in: context)!])
        }
    }
    func pause() { queue.async { _ = self.main?.invokeMethod("pause", withArguments: []) } }
    func active(_ done: @escaping (Bool) -> Void) { queue.async { done(self.main?.invokeMethod("active", withArguments: [])?.toBool() ?? false) } }

    private func handle(_ what: String, _ args: [String: Any], _ done: @escaping (Result<Any?, Error>) -> Void) {
        let files = FileManager.default
        func text(_ name: String) -> String { args[name] as? String ?? "" }
        func attempt(_ work: () throws -> Any?) { done(Result { try work() }.mapError { error in
            let code = (error as NSError).code
            return error is Failure ? error : Failure(code: code == NSFileReadNoSuchFileError || code == NSFileNoSuchFileError ? "ENOENT" : "EIO")
        }) }
        switch what {
        case "fetch": fetch(args, done)
        case "listen": door.open { done($0.map { ["id": $0.id, "port": $0.port] }) }
        case "unlisten": door.close(args["id"] as? Int ?? 0); done(.success(nil))
        case "respond": door.answer(args["id"] as? Int ?? 0, args["status"] as? Int ?? 200, args["headers"] as? [String: String] ?? [:], text("body")); done(.success(nil))
        case "sealer": done(.success(true)) // sealing itself says when it is not possible
        case "seal": attempt { try sealer.seal(Data(text("text").utf8)).base64EncodedString() }
        case "unseal": attempt { String(decoding: try sealer.unseal(Data(base64Encoded: text("data")) ?? Data()), as: UTF8.self) }
        case "mkdir": attempt { try files.createDirectory(atPath: text("path"), withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700]); return nil }
        case "readdir": attempt { try files.contentsOfDirectory(atPath: text("path")) }
        case "read": attempt { try Data(contentsOf: URL(fileURLWithPath: text("path"))).base64EncodedString() }
        case "write": attempt { try writePrivate(Data(base64Encoded: text("data")) ?? Data(), to: URL(fileURLWithPath: text("path"))); return nil }
        case "rename": attempt { guard rename(text("from"), text("to")) == 0 else { throw Failure(code: "EIO") }; return nil }
        case "rm": attempt { if files.fileExists(atPath: text("path")) { try files.removeItem(atPath: text("path")) }; return nil }
        case "stat": attempt {
            let info = try files.attributesOfItem(atPath: text("path"))
            func ms(_ key: FileAttributeKey) -> Double { ((info[key] as? Date)?.timeIntervalSince1970 ?? 0) * 1000 }
            return ["file": info[.type] as? FileAttributeType == .typeRegular, "size": info[.size] as? Int ?? 0, "mtimeMs": ms(.modificationDate), "birthtimeMs": ms(.creationDate)] as [String: Any]
        }
        default: DispatchQueue.main.async { self.window(what, args, done) }
        }
    }

    /// Codes for problems that happen before anything left this computer; the rules treat every other failure as "maybe done".
    private static let neverSent: [URLError.Code: String] = [.cannotFindHost: "ENOTFOUND", .dnsLookupFailed: "EAI_AGAIN", .cannotConnectToHost: "ECONNREFUSED", .notConnectedToInternet: "ENETUNREACH"]

    private func fetch(_ args: [String: Any], _ done: @escaping (Result<Any?, Error>) -> Void) {
        guard let url = (args["url"] as? String).flatMap(URL.init(string:)) else { return done(.failure(Failure(code: "EINVAL"))) }
        var request = URLRequest(url: url)
        request.httpMethod = args["method"] as? String
        for (name, value) in args["headers"] as? [String: String] ?? [:] { request.setValue(value, forHTTPHeaderField: name) }
        if let body = args["body"] as? String { request.httpBody = Data(body.utf8) }
        let id = String(args["id"] as? Int ?? 0)
        let task = net.dataTask(with: request) { data, response, error in
            self.queue.async { self.tasks[id] = nil }
            if let error { return done(.failure(Failure(code: (error as? URLError).flatMap { Self.neverSent[$0.code] } ?? "FAILED"))) }
            done(.success(["status": (response as? HTTPURLResponse)?.statusCode ?? 0, "text": String(decoding: data ?? Data(), as: UTF8.self)] as [String: Any]))
        }
        tasks[id] = task
        task.resume()
    }
}

// MARK: - The window

/// Serves the window's own files; nothing else can be loaded into it as a page.
final class Pages: NSObject, WKURLSchemeHandler {
    static let scheme = "listsubscribe"
    private let folder: URL
    init(folder: URL) { self.folder = folder.standardizedFileURL }
    func webView(_ webView: WKWebView, start task: WKURLSchemeTask) {
        let kinds = ["html": "text/html", "js": "text/javascript", "css": "text/css", "woff2": "font/woff2"]
        guard let url = task.request.url, let kind = kinds[url.pathExtension],
              case let file = folder.appendingPathComponent(url.path).standardizedFileURL, file.path.hasPrefix(folder.path + "/"), let data = try? Data(contentsOf: file)
        else { return task.didFailWithError(URLError(.fileDoesNotExist)) }
        task.didReceive(HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: ["content-type": "\(kind); charset=utf-8", "content-length": String(data.count)])!)
        task.didReceive(data)
        task.didFinish()
    }
    func webView(_ webView: WKWebView, stop task: WKURLSchemeTask) {}
}

final class Web: WKWebView {
    /// WebKit does not tell a page where a dropped file is, so the last one is kept here.
    private(set) var dropped: String?
    override func performDragOperation(_ sender: NSDraggingInfo) -> Bool {
        dropped = (sender.draggingPasteboard.readObjects(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true]) as? [URL])?.first?.path
        return super.performDragOperation(sender)
    }
    override func willOpenMenu(_ menu: NSMenu, with event: NSEvent) {
        super.willOpenMenu(menu, with: event)
        let useful = ["Copy", "Cut", "Paste", "LookUp"]
        for item in menu.items where !useful.contains(where: { item.identifier?.rawValue.contains($0) ?? false }) { menu.removeItem(item) }
    }
}

/// The strip next to the window buttons moves the window, like any title bar.
final class Handle: NSView {
    override func mouseDown(with event: NSEvent) { if event.clickCount == 2 { window?.performZoom(nil) } else { window?.performDrag(with: event) } }
}

final class App: NSObject, NSApplicationDelegate, NSWindowDelegate, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandlerWithReply {
    private let home: URL
    private let sealer: Sealer
    private let core: Core
    private var window: NSWindow!
    private var web: Web!
    private var awake: NSObjectProtocol?
    private var wasWorking = false
    /// Every language the app speaks, English first: [["en", "English"], ...]
    private lazy var languages = try! JSONDecoder().decode([[String]].self, from: Data(contentsOf: resources.appendingPathComponent("text/languages.json")))
    private var language = "en"
    private let resources = Bundle.main.resourceURL!
    #if TESTING
    private let google = ProcessInfo.processInfo.environment["LISTSUBSCRIBE_FAKE_GOOGLE"]
    #endif

    override init() {
        let files = FileManager.default
        var base = files.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0].appendingPathComponent("ListSubscribe")
        #if TESTING
        base = URL(fileURLWithPath: ProcessInfo.processInfo.environment["LISTSUBSCRIBE_HOME"]!)
        #endif
        home = base
        sealer = Sealer(folder: base.appendingPathComponent("mac"))
        core = Core(sealer: sealer)
    }
    private var data: URL { home.appendingPathComponent("mac") }
    /// One part of the chosen language's file: the menus and questions of the Mac ("mac"), or the page in the browser ("page").
    private func words(_ part: String) -> [String: String] {
        let file = try? JSONSerialization.jsonObject(with: Data(contentsOf: resources.appendingPathComponent("text/\(language).json"))) as? [String: Any]
        return file?[part] as? [String: String] ?? [:]
    }
    private var menuWords: [String: String] = [:]
    private func say(_ key: String) -> String { menuWords[key] ?? key }

    func applicationDidFinishLaunching(_ note: Notification) {
        guard onlyOne() else { return NSApp.terminate(nil) }
        // What the user chose here, else the first of the Mac's own languages that the app speaks, else English.
        let codes = languages.map { $0[0] }
        let chosen = UserDefaults.standard.string(forKey: "language")
        language = chosen.flatMap { codes.contains($0) ? $0 : nil } ?? Bundle.preferredLocalizations(from: codes, forPreferences: Locale.preferredLanguages).first ?? "en"
        #if TESTING
        language = ProcessInfo.processInfo.environment["LISTSUBSCRIBE_LANGUAGE"] ?? "en"
        #endif
        core.window = { [unowned self] in self.asked($0, $1, $2) }
        makeMenu()
        makeWindow()
        let script = try! String(contentsOf: resources.appendingPathComponent("core.js"), encoding: .utf8)
        var setup: [String: Any] = ["dataFolder": data.path, "downloadsFolder": FileManager.default.urls(for: .downloadsDirectory, in: .userDomainMask)[0].path]
        #if TESTING
        setup["google"] = google
        setup["downloadsFolder"] = ProcessInfo.processInfo.environment["LISTSUBSCRIBE_DOWNLOADS"]
        #endif
        core.start(script: script, setup: setup)
        #if TESTING
        listenToTest()
        #endif
    }

    /// Two running copies would write over each other's progress.
    private func onlyOne() -> Bool {
        try? FileManager.default.createDirectory(at: home, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let file = Darwin.open(home.appendingPathComponent("running.lock").path, O_CREAT | O_RDWR, 0o600)
        if file < 0 || flock(file, LOCK_EX | LOCK_NB) == 0 { return true }
        NSRunningApplication.runningApplications(withBundleIdentifier: Bundle.main.bundleIdentifier ?? "").first { $0 != .current }?.activate()
        return false
    }

    private func makeWindow() {
        let settings = WKWebViewConfiguration()
        settings.setURLSchemeHandler(Pages(folder: resources.appendingPathComponent("window")), forURLScheme: Pages.scheme)
        let bridge = """
        document.documentElement.classList.add('mac');
        (() => { let listener = () => {}, last = null;
          Object.defineProperty(window, 'listsubscribeState', { value: text => { last = JSON.parse(text); listener(last) } });
          window.listsubscribe = { pathOf: () => 'dropped.json', onState: run => { listener = run; if (last) run(last) },
            call: async (name, ...args) => JSON.parse(await window.webkit.messageHandlers.command.postMessage([name, JSON.stringify(args)])) } })()
        """
        settings.userContentController.addUserScript(WKUserScript(source: bridge, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        settings.userContentController.addScriptMessageHandler(self, contentWorld: .page, name: "command")
        #if TESTING
        settings.websiteDataStore = .nonPersistent()
        #endif
        window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1320, height: 860), styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView], backing: .buffered, defer: false)
        window.title = "ListSubscribe"
        window.titleVisibility = .hidden
        window.titlebarAppearsTransparent = true
        window.minSize = NSSize(width: 980, height: 620)
        window.backgroundColor = NSColor(red: 0.08, green: 0.26, blue: 0.30, alpha: 1)
        window.isReleasedWhenClosed = false
        window.delegate = self
        web = Web(frame: window.contentLayoutRect, configuration: settings)
        web.navigationDelegate = self
        web.uiDelegate = self
        web.allowsLinkPreview = false
        let content = NSView(frame: NSRect(x: 0, y: 0, width: 1320, height: 860))
        web.frame = content.bounds
        web.autoresizingMask = [.width, .height]
        let handle = Handle(frame: NSRect(x: 0, y: content.bounds.height - 30, width: content.bounds.width, height: 30))
        handle.autoresizingMask = [.width, .minYMargin]
        content.addSubview(web)
        content.addSubview(handle)
        window.contentView = content
        window.center()
        load()
        #if TESTING
        window.orderFrontRegardless()
        #else
        window.setFrameAutosaveName("main")
        window.makeKeyAndOrderFront(nil)
        NSApp.activate()
        #endif
    }
    private func load() { web.load(URLRequest(url: URL(string: "\(Pages.scheme)://app/index.html?lang=\(language)")!)) }

    // Only the app's own page; links never open inside the window.
    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        decisionHandler(action.request.url?.scheme == Pages.scheme && action.targetFrame?.isMainFrame == true ? .allow : .cancel)
    }
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? { nil }
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { load() }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage, replyHandler: @escaping (Any?, String?) -> Void) {
        guard message.frameInfo.isMainFrame, message.frameInfo.securityOrigin.protocol == Pages.scheme, let parts = message.body as? [String], parts.count == 2 else { return replyHandler(nil, "refused") }
        var args = parts[1]
        if parts[0] == "useFile" {
            let slot = ((try? JSONSerialization.jsonObject(with: Data(args.utf8))) as? [Any])?.first ?? ""
            args = json([slot, web.dropped ?? ""])
        }
        core.command(parts[0], args) { reply in DispatchQueue.main.async { replyHandler(reply, nil) } }
    }

    // MARK: What the rules ask the window to do

    private static let browserHosts: Set<String> = ["accounts.google.com", "console.cloud.google.com"]

    private func asked(_ what: String, _ args: [String: Any], _ done: @escaping (Result<Any?, Error>) -> Void) {
        let path = args["path"] as? String ?? ""
        switch what {
        case "state":
            web.callAsyncJavaScript("window.listsubscribeState?.(text)", arguments: ["text": args["state"] as? String ?? "null"], in: nil, in: .page)
            progress(status: args["status"] as? String ?? "", done: args["done"] as? Int ?? 0, all: args["all"] as? Int ?? 0)
        case "browse":
            let text = args["url"] as? String ?? ""
            #if TESTING
            if let google {
                var visit = URLComponents(string: "\(google)/browser")!
                visit.percentEncodedQuery = "url=" + text.addingPercentEncoding(withAllowedCharacters: .alphanumerics)!
                URLSession.shared.dataTask(with: visit.url!).resume()
                return done(.success(nil))
            }
            #endif
            guard let url = URL(string: text), url.scheme == "https", Self.browserHosts.contains(url.host() ?? ""), NSWorkspace.shared.open(url) else { return done(.failure(Failure(code: "EINVAL"))) }
        case "forward":
            #if !TESTING
            window.makeKeyAndOrderFront(nil)
            NSApp.activate()
            #endif
        case "showFolder":
            try? FileManager.default.createDirectory(atPath: path, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
            NSWorkspace.shared.open(URL(fileURLWithPath: path))
        case "pickFile":
            let panel = NSOpenPanel()
            panel.allowedContentTypes = [.json]
            panel.directoryURL = FileManager.default.urls(for: .downloadsDirectory, in: .userDomainMask)[0]
            return panel.beginSheetModal(for: window) { done(.success($0 == .OK ? panel.url?.path : nil)) }
        case "offerTrash":
            #if !TESTING
            let alert = NSAlert()
            alert.messageText = say("trashTitle")
            alert.informativeText = say("trashText")
            alert.addButton(withTitle: say("trashYes"))
            alert.addButton(withTitle: say("trashNo"))
            alert.beginSheetModal(for: window) { if $0 == .alertFirstButtonReturn { try? FileManager.default.trashItem(at: URL(fileURLWithPath: path), resultingItemURL: nil) } }
            #endif
        case "words": return done(.success(words("page")))
        default: return done(.failure(Failure(code: "EINVAL")))
        }
        done(.success(nil))
    }

    /// While channels are moving the Mac stays awake and the Dock icon counts; it hops once when they have arrived.
    private func progress(status: String, done: Int, all: Int) {
        let working = status == "running"
        if working, awake == nil { awake = ProcessInfo.processInfo.beginActivity(options: [.userInitiated, .idleSystemSleepDisabled], reason: "Moving channels") }
        if !working, let item = awake { ProcessInfo.processInfo.endActivity(item); awake = nil }
        NSApp.dockTile.badgeLabel = working ? "\(done)/\(all)" : nil
        if wasWorking, status == "done", !NSApp.isActive { NSApp.requestUserAttention(.informationalRequest) }
        wasWorking = working
    }

    // MARK: Menu, closing, quitting

    private func makeMenu() {
        menuWords = words("mac")
        let bar = NSMenu()
        func menu(_ title: String, _ items: [NSMenuItem]) { let item = NSMenuItem(), menu = NSMenu(title: title); menu.items = items; item.submenu = menu; bar.addItem(item) }
        func item(_ title: String, _ action: Selector?, _ key: String = "", _ keys: NSEvent.ModifierFlags = .command) -> NSMenuItem { let item = NSMenuItem(title: title, action: action, keyEquivalent: key); item.keyEquivalentModifierMask = keys; return item }
        menu("ListSubscribe", [
            item(say("about"), #selector(NSApplication.orderFrontStandardAboutPanel(_:))), .separator(),
            item(say("backups"), #selector(showBackups)), .separator(),
            item(say("hide"), #selector(NSApplication.hide(_:)), "h"), item(say("hideOthers"), #selector(NSApplication.hideOtherApplications(_:)), "h", [.command, .option]), .separator(),
            item(say("quit"), #selector(NSApplication.terminate(_:)), "q"),
        ])
        menu(say("edit"), [
            item(say("undo"), Selector(("undo:")), "z"), item(say("redo"), Selector(("redo:")), "z", [.command, .shift]), .separator(),
            item(say("cut"), #selector(NSText.cut(_:)), "x"), item(say("copy"), #selector(NSText.copy(_:)), "c"), item(say("paste"), #selector(NSText.paste(_:)), "v"), item(say("selectAll"), #selector(NSText.selectAll(_:)), "a"),
        ])
        menu(say("language"), languages.map { pair in
            let code = pair[0], choice = item(pair[1], #selector(chooseLanguage(_:)))
            choice.representedObject = code
            choice.state = code == language ? .on : .off
            return choice
        })
        menu(say("window"), [
            item(say("minimize"), #selector(NSWindow.performMiniaturize(_:)), "m"), item(say("zoom"), #selector(NSWindow.performZoom(_:))),
            item(say("fullScreen"), #selector(NSWindow.toggleFullScreen(_:)), "f", [.command, .control]), .separator(), item(say("close"), #selector(NSWindow.performClose(_:)), "w"),
        ])
        for entry in bar.items { for item in entry.submenu!.items where item.action == #selector(showBackups) || item.action == #selector(chooseLanguage(_:)) { item.target = self } }
        NSApp.mainMenu = bar
    }
    @objc private func showBackups() { core.command("showBackups", "[]") { _ in } }
    @objc private func chooseLanguage(_ item: NSMenuItem) {
        guard let code = item.representedObject as? String, code != language else { return }
        language = code
        #if !TESTING
        UserDefaults.standard.set(code, forKey: "language")
        #endif
        makeMenu()
        load()
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ app: NSApplication) -> Bool { true }
    func applicationSupportsSecureRestorableState(_ app: NSApplication) -> Bool { true }
    /// The channel in flight finishes (at most five seconds); the rest stays saved for next time.
    func applicationShouldTerminate(_ app: NSApplication) -> NSApplication.TerminateReply {
        let until = Date().addingTimeInterval(5)
        core.pause()
        func check() {
            core.active { [self] active in
                // Not DispatchQueue.main: AppKit waits in a loop of its own here, which that queue may be stuck behind.
                RunLoop.main.perform(inModes: [.common, .modalPanel]) {
                    if !active || Date() > until { return app.reply(toApplicationShouldTerminate: true) }
                    self.core.queue.asyncAfter(deadline: .now() + 0.05) { check() }
                }
                CFRunLoopWakeUp(CFRunLoopGetMain())
            }
        }
        check()
        return .terminateLater
    }

    // MARK: For tests only

    #if TESTING
    /// One JSON request per line: run JavaScript in the window, take a picture, or quit.
    private func listenToTest() {
        Thread.detachNewThread { [unowned self] in
            while let line = readLine() {
                guard let ask = (try? JSONSerialization.jsonObject(with: Data(line.utf8))) as? [String: Any], let id = ask["id"] as? Int else { continue }
                func answer(_ value: Any?, _ error: String? = nil) { print(json(["id": id, "value": value ?? NSNull(), "error": error ?? NSNull()])); fflush(stdout) }
                DispatchQueue.main.async {
                    if let js = ask["js"] as? String {
                        self.web.callAsyncJavaScript(js, arguments: [:], in: nil, in: .page) { result in
                            switch result { case .success(let value): answer(value); case .failure(let error): answer(nil, "\((error as NSError).userInfo)") }
                        }
                    } else if let path = ask["shot"] as? String {
                        self.web.takeSnapshot(with: nil) { image, _ in
                            let data = image?.tiffRepresentation.flatMap(NSBitmapImageRep.init(data:))?.representation(using: .png, properties: [:])
                            try? data?.write(to: URL(fileURLWithPath: path)); answer(data != nil)
                        }
                    } else if let choice = ask["menu"] as? String {
                        // Presses the item with this name; answers with every name in the menus.
                        let all = NSApp.mainMenu!.items.flatMap { $0.submenu!.items }
                        if let item = all.first(where: { $0.title == choice }), let action = item.action { NSApp.sendAction(action, to: item.target, from: item) }
                        answer(all.map(\.title) + NSApp.mainMenu!.items.map { $0.submenu!.title })
                    } else if ask["quit"] != nil { answer(true); RunLoop.main.perform { NSApp.terminate(nil) } }
                }
            }
        }
    }
    #endif
}

@main enum Main {
    static let delegate = App()
    static func main() {
        let app = NSApplication.shared
        #if TESTING
        app.setActivationPolicy(.accessory)
        #else
        app.setActivationPolicy(.regular)
        #endif
        app.delegate = delegate
        app.run()
    }
}
