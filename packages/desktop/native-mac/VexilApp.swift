import Cocoa
import WebKit

final class VexilDesktopAppDelegate: NSObject, NSApplicationDelegate, WKScriptMessageHandler {
    private var window: NSWindow!
    private var webView: WKWebView!
    private var serverProcess: Process?

    func applicationDidFinishLaunching(_ notification: Notification) {
        let contentRect = NSRect(x: 0, y: 0, width: 1340, height: 860)
        window = NSWindow(
            contentRect: contentRect,
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered,
            defer: false
        )
        window.title = "Vexil"
        window.center()
        window.appearance = NSAppearance(named: .darkAqua)
        window.backgroundColor = NSColor(calibratedRed: 0.118, green: 0.118, blue: 0.118, alpha: 1.0)

        let config = WKWebViewConfiguration()
        config.userContentController.add(self, name: "vexilNative")
        webView = WKWebView(frame: contentRect, configuration: config)
        webView.autoresizingMask = [.width, .height]
        window.contentView = webView
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)

        startBackendAndLoad()
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        return true
    }

    func applicationWillTerminate(_ notification: Notification) {
        serverProcess?.terminate()
    }

    private func startBackendAndLoad() {
        let exeDir = URL(fileURLWithPath: CommandLine.arguments[0]).deletingLastPathComponent()
        let scriptPath = exeDir.appendingPathComponent("vexil-app.js").path

        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: "/usr/bin/env")
        var args = ["node", scriptPath, "--server-only", "--native-dialogs"]
        if CommandLine.arguments.count > 1 {
            args.append(contentsOf: CommandLine.arguments.dropFirst())
        }
        proc.arguments = args
        proc.currentDirectoryURL = exeDir

        let pipe = Pipe()
        proc.standardOutput = pipe
        serverProcess = proc

        do {
            try proc.run()
        } catch {
            showError("Failed to launch Node.js backend: \(error.localizedDescription)")
            return
        }

        DispatchQueue.global(qos: .userInitiated).async {
            let handle = pipe.fileHandleForReading
            var buffer = Data()
            while true {
                let chunk = handle.availableData
                if chunk.isEmpty { break }
                buffer.append(chunk)
                if let text = String(data: buffer, encoding: .utf8) {
                    for line in text.split(separator: "\n") {
                        let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
                        if trimmed.hasPrefix("{"),
                           let data = trimmed.data(using: .utf8),
                           let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                           let urlStr = obj["url"] as? String,
                           let url = URL(string: urlStr) {
                            DispatchQueue.main.async {
                                self.webView.load(URLRequest(url: url))
                            }
                            return
                        }
                    }
                }
            }
        }
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let body = message.body as? [String: Any],
              let action = body["action"] as? String else { return }

        if action == "pick_folder" {
            let mode = (body["mode"] as? String) ?? "switch"
            let panel = NSOpenPanel()
            panel.canChooseDirectories = true
            panel.canChooseFiles = false
            panel.allowsMultipleSelection = false
            panel.canCreateDirectories = true
            panel.prompt = mode == "add" ? "Add Folder" : "Open Folder"
            panel.beginSheetModal(for: window) { response in
                if response == .OK, let url = panel.url {
                    self.sendNativeResult(["type": "folder_picked", "mode": mode, "path": url.path])
                }
            }
        } else if action == "pick_files" {
            let source = (body["source"] as? String) ?? "workspace"
            let target = (body["target"] as? String) ?? "composer"
            let panel = NSOpenPanel()
            panel.canChooseDirectories = false
            panel.canChooseFiles = true
            panel.allowsMultipleSelection = true
            if source == "images" {
                panel.allowedFileTypes = ["png", "jpg", "jpeg", "webp", "gif"]
            }
            panel.beginSheetModal(for: window) { response in
                if response == .OK {
                    let paths = panel.urls.map { $0.path }
                    self.sendNativeResult(["type": "files_picked", "target": target, "paths": paths])
                }
            }
        }
    }

    private func sendNativeResult(_ payload: [String: Any]) {
        guard let data = try? JSONSerialization.data(withJSONObject: payload),
              let json = String(data: data, encoding: .utf8) else { return }
        webView.evaluateJavaScript("window.__vexilNativeResult && window.__vexilNativeResult(\(json));")
    }

    private func showError(_ message: String) {
        DispatchQueue.main.async {
            self.webView.loadHTMLString(
                "<html><body style='background:#1e1e1e;color:#ccc;font-family:-apple-system;padding:40px'><h3>Vexil Desktop</h3><p>\(message)</p></body></html>",
                baseURL: nil
            )
        }
    }
}

let app = NSApplication.shared
let delegate = VexilDesktopAppDelegate()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
