import Cocoa
import Foundation

struct AgentInfo: Decodable {
    let id: String
    let role: String
    let status: String
}

struct HealthState: Decodable {
    let workspace: String
    let pid: Int
    let pending: Int
    let queued: Int
    let busy: Bool
    let agents: [AgentInfo]
}

struct NetworkConfigSnapshot: Decodable {
    let enabled: Bool?
    let port: Int?
    let pairingCode: String?
    let pairingEnabled: Bool?
}

func resolveNodePath() -> String? {
    let fm = FileManager.default
    let pathEnv = ProcessInfo.processInfo.environment["PATH"] ?? ""
    for dir in pathEnv.split(separator: ":") {
        let candidate = URL(fileURLWithPath: String(dir)).appendingPathComponent("node").path
        if fm.isExecutableFile(atPath: candidate) { return candidate }
    }
    let home = NSHomeDirectory()
    var fallbacks = [
        "/opt/homebrew/bin/node",
        "/usr/local/bin/node",
        "\(home)/.volta/bin/node",
        "\(home)/.asdf/shims/node",
        "\(home)/.local/bin/node",
    ]
    let nvmDir = "\(home)/.nvm/versions/node"
    if let versions = try? fm.contentsOfDirectory(atPath: nvmDir) {
        for ver in versions.sorted(by: { $0.compare($1, options: .numeric) == .orderedDescending }) {
            fallbacks.append("\(nvmDir)/\(ver)/bin/node")
        }
    }
    for candidate in fallbacks {
        if fm.isExecutableFile(atPath: candidate) { return candidate }
    }
    return nil
}

func executableDir() -> URL {
    let execPath = CommandLine.arguments.first ?? "."
    return URL(fileURLWithPath: execPath).resolvingSymlinksInPath().deletingLastPathComponent()
}

func showAlert(title: String, message: String, style: NSAlert.Style = .informational) {
    NSApp.activate(ignoringOtherApps: true)
    let alert = NSAlert()
    alert.messageText = title
    alert.informativeText = message
    alert.alertStyle = style
    alert.addButton(withTitle: "OK")
    alert.runModal()
}

func confirmAction(_ message: String) -> Bool {
    NSApp.activate(ignoringOtherApps: true)
    let alert = NSAlert()
    alert.messageText = "Vexil"
    alert.informativeText = message
    alert.alertStyle = .warning
    alert.addButton(withTitle: "Confirm")
    alert.addButton(withTitle: "Cancel")
    return alert.runModal() == .alertFirstButtonReturn
}

func launchWorkspace(pathArg: String?) {
    var workspace: String
    if let arg = pathArg, !arg.isEmpty {
        workspace = URL(fileURLWithPath: arg).standardizedFileURL.path
    } else {
        NSApp.activate(ignoringOtherApps: true)
        let panel = NSOpenPanel()
        panel.message = "Start Vexil for a workspace"
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.allowsMultipleSelection = false
        guard panel.runModal() == .OK, let url = panel.url else { return }
        workspace = url.path
    }

    var isDir: ObjCBool = false
    guard FileManager.default.fileExists(atPath: workspace, isDirectory: &isDir), isDir.boolValue else {
        showAlert(title: "Vexil could not start", message: "Folder not found: \(workspace)", style: .critical)
        return
    }

    guard let nodeBin = resolveNodePath() else {
        showAlert(title: "Vexil could not start", message: "Node.js 20+ was not found on PATH or in Homebrew.", style: .critical)
        return
    }

    let cliPath = executableDir().appendingPathComponent("vexil.js").path
    let proc = Process()
    proc.executableURL = URL(fileURLWithPath: nodeBin)
    proc.arguments = [cliPath, "start", "."]
    proc.currentDirectoryURL = URL(fileURLWithPath: workspace)
    let errPipe = Pipe()
    proc.standardOutput = Pipe()
    proc.standardError = errPipe

    do {
        try proc.run()
        proc.waitUntilExit()
        if proc.terminationStatus != 0 {
            let errData = errPipe.fileHandleForReading.readDataToEndOfFile()
            let errText = String(data: errData, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? "Unknown error"
            showAlert(title: "Vexil could not start", message: errText, style: .critical)
        }
    } catch {
        showAlert(title: "Vexil could not start", message: error.localizedDescription, style: .critical)
    }
}

final class TrayDelegate: NSObject, NSApplicationDelegate {
    private var statusItem: NSStatusItem!
    private var normalIcon: NSImage!
    private var pendingIcon: NSImage!
    private var currentStates: [HealthState] = []
    private let storageDir = ProcessInfo.processInfo.environment["VEXIL_STORAGE_DIR"]

    func applicationDidFinishLaunching(_ notification: Notification) {
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        normalIcon = loadIcon(withPendingBadge: false)
        pendingIcon = loadIcon(withPendingBadge: true)

        if let button = statusItem.button {
            button.image = normalIcon
            button.toolTip = "Vexil"
        }

        rebuildMenu()
        startReadingStdin()
    }

    private func loadIcon(withPendingBadge pending: Bool) -> NSImage {
        let size = NSSize(width: 18, height: 18)
        let dir = executableDir()
        let candidates = [
            dir.appendingPathComponent("vexil.png"),
            dir.deletingLastPathComponent().appendingPathComponent("media/vexil.png"),
        ]
        var base: NSImage?
        for url in candidates {
            if let img = NSImage(contentsOf: url) {
                base = img
                break
            }
        }

        let rendered = NSImage(size: size)
        rendered.lockFocus()
        if let base = base {
            base.draw(in: NSRect(origin: .zero, size: size), from: .zero, operation: .sourceOver, fraction: 1.0)
        } else {
            let attrs: [NSAttributedString.Key: Any] = [
                .font: NSFont.boldSystemFont(ofSize: 13),
                .foregroundColor: NSColor.labelColor,
            ]
            NSString(string: "V").draw(at: NSPoint(x: 4, y: 1), withAttributes: attrs)
        }
        if pending {
            NSColor(calibratedRed: 0.96, green: 0.72, blue: 0.12, alpha: 1.0).setFill()
            NSBezierPath(ovalIn: NSRect(x: 11.5, y: 11.5, width: 6, height: 6)).fill()
            NSColor.black.withAlphaComponent(0.6).setStroke()
            let ring = NSBezierPath(ovalIn: NSRect(x: 11.5, y: 11.5, width: 6, height: 6))
            ring.lineWidth = 0.75
            ring.stroke()
        }
        rendered.unlockFocus()
        rendered.isTemplate = false
        return rendered
    }

    private func startReadingStdin() {
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            while let line = readLine(strippingNewline: true) {
                guard let data = line.data(using: .utf8),
                      let states = try? JSONDecoder().decode([HealthState].self, from: data) else {
                    continue
                }
                DispatchQueue.main.async {
                    self?.currentStates = states
                    self?.rebuildMenu()
                }
            }
            DispatchQueue.main.async {
                NSApp.terminate(nil)
            }
        }
    }

    private func readNetworkConfig() -> NetworkConfigSnapshot? {
        guard let storageDir = storageDir, !storageDir.isEmpty else { return nil }
        let file = URL(fileURLWithPath: storageDir).appendingPathComponent("network/config.json")
        guard let data = try? Data(contentsOf: file) else { return nil }
        return try? JSONDecoder().decode(NetworkConfigSnapshot.self, from: data)
    }

    private func rebuildMenu() {
        let activeCount = currentStates.reduce(0) { $0 + $1.agents.count }
        let pendingCount = currentStates.reduce(0) { $0 + $1.pending }
        let queuedCount = currentStates.reduce(0) { $0 + $1.queued }
        let summary = "Vexil | \(activeCount) active | \(pendingCount) pending | \(queuedCount) queued"

        if let button = statusItem.button {
            button.image = pendingCount > 0 ? pendingIcon : normalIcon
            button.toolTip = summary
        }

        let menu = NSMenu()
        menu.autoenablesItems = false

        let header = NSMenuItem(title: summary, action: nil, keyEquivalent: "")
        header.isEnabled = false
        menu.addItem(header)
        menu.addItem(NSMenuItem.separator())

        if currentStates.isEmpty {
            let idleItem = NSMenuItem(title: "No active workspaces", action: nil, keyEquivalent: "")
            idleItem.isEnabled = false
            menu.addItem(idleItem)
        } else {
            for state in currentStates {
                let name = URL(fileURLWithPath: state.workspace).lastPathComponent
                let item = NSMenuItem(title: "\(name)  (PID \(state.pid))", action: nil, keyEquivalent: "")
                let sub = NSMenu()
                sub.autoenablesItems = false

                let pathItem = NSMenuItem(title: state.workspace, action: nil, keyEquivalent: "")
                pathItem.isEnabled = false
                sub.addItem(pathItem)
                sub.addItem(NSMenuItem.separator())

                for agent in state.agents {
                    let label = "\(agent.role) (\(agent.status))"
                    let cancelItem = NSMenuItem(
                        title: "Cancel \(label)",
                        action: #selector(handleCancelAgent(_:)),
                        keyEquivalent: ""
                    )
                    cancelItem.target = self
                    cancelItem.representedObject = [
                        "workspace": state.workspace,
                        "runId": agent.id,
                        "label": label,
                    ]
                    sub.addItem(cancelItem)
                }

                if state.queued > 0 {
                    let clearItem = NSMenuItem(
                        title: "Clear queue (\(state.queued))",
                        action: #selector(handleClearQueue(_:)),
                        keyEquivalent: ""
                    )
                    clearItem.target = self
                    clearItem.representedObject = state.workspace
                    sub.addItem(clearItem)
                }

                let stopItem = NSMenuItem(
                    title: "Stop workspace",
                    action: #selector(handleStopWorkspace(_:)),
                    keyEquivalent: ""
                )
                stopItem.target = self
                stopItem.representedObject = state.workspace
                stopItem.isEnabled = !state.busy
                sub.addItem(stopItem)

                item.submenu = sub
                menu.addItem(item)
            }
        }

        menu.addItem(NSMenuItem.separator())

        let startWsItem = NSMenuItem(
            title: "Start Workspace…",
            action: #selector(handleStartWorkspace(_:)),
            keyEquivalent: ""
        )
        startWsItem.target = self
        menu.addItem(startWsItem)

        if let net = readNetworkConfig(), let code = net.pairingCode, !code.isEmpty {
            menu.addItem(NSMenuItem.separator())
            let enabledStr = (net.enabled ?? true) ? "On" : "Off"
            let statusLine = NSMenuItem(
                title: "Remote LAN Access: \(enabledStr)",
                action: nil,
                keyEquivalent: ""
            )
            statusLine.isEnabled = false
            menu.addItem(statusLine)

            let copyCode = NSMenuItem(
                title: "Copy Pairing Code (\(code))",
                action: #selector(handleCopyPairingCode(_:)),
                keyEquivalent: ""
            )
            copyCode.target = self
            copyCode.representedObject = code
            menu.addItem(copyCode)
        }

        statusItem.menu = menu
    }

    @objc private func handleCancelAgent(_ sender: NSMenuItem) {
        guard let info = sender.representedObject as? [String: String],
              let workspace = info["workspace"],
              let runId = info["runId"],
              let label = info["label"] else { return }
        if confirmAction("Cancel \(label)?") {
            sendCommand(workspace: workspace, command: ["type": "cancel_subagent", "runId": runId])
        }
    }

    @objc private func handleClearQueue(_ sender: NSMenuItem) {
        guard let workspace = sender.representedObject as? String else { return }
        if confirmAction("Discard queued messages?") {
            sendCommand(workspace: workspace, command: ["type": "clear_queued_messages"])
        }
    }

    @objc private func handleStopWorkspace(_ sender: NSMenuItem) {
        guard let workspace = sender.representedObject as? String else { return }
        if confirmAction("Stop the helper for \(workspace)?") {
            sendCommand(workspace: workspace, command: ["type": "shutdown"])
        }
    }

    @objc private func handleStartWorkspace(_ sender: NSMenuItem) {
        launchWorkspace(pathArg: nil)
    }

    @objc private func handleCopyPairingCode(_ sender: NSMenuItem) {
        guard let code = sender.representedObject as? String else { return }
        let pb = NSPasteboard.general
        pb.clearContents()
        pb.setString(code, forType: .string)
    }

    private func sendCommand(workspace: String, command: [String: Any]) {
        let payload: [String: Any] = ["workspace": workspace, "command": command]
        guard let data = try? JSONSerialization.data(withJSONObject: payload),
              let str = String(data: data, encoding: .utf8) else { return }
        if let out = (str + "\n").data(using: .utf8) {
            FileHandle.standardOutput.write(out)
        }
    }
}

func launchDaemon() {
    guard let nodeBin = resolveNodePath() else {
        showAlert(title: "Vexil service could not start", message: "Node.js 20+ was not found on PATH or in Homebrew.", style: .critical)
        return
    }
    let dir = executableDir()
    let cliPath = dir.appendingPathComponent("vexil.js").path
    let proc = Process()
    proc.executableURL = URL(fileURLWithPath: nodeBin)
    proc.arguments = [cliPath, "daemon"]
    proc.currentDirectoryURL = dir
    let errPipe = Pipe()
    proc.standardOutput = Pipe()
    proc.standardError = errPipe
    do {
        try proc.run()
        proc.waitUntilExit()
        if proc.terminationStatus != 0 {
            let errData = errPipe.fileHandleForReading.readDataToEndOfFile()
            let errText = String(data: errData, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? "Unknown error"
            showAlert(title: "Vexil service could not start", message: errText, style: .critical)
        }
    } catch {
        showAlert(title: "Vexil service could not start", message: error.localizedDescription, style: .critical)
    }
}

let args = Array(CommandLine.arguments.dropFirst())
let app = NSApplication.shared
if args.count == 1 && args[0] == "--managed" {
    app.setActivationPolicy(.accessory)
    let delegate = TrayDelegate()
    app.delegate = delegate
    app.run()
} else if args.count == 1 && args[0] == "--daemon" {
    app.setActivationPolicy(.accessory)
    launchDaemon()
} else {
    app.setActivationPolicy(.accessory)
    launchWorkspace(pathArg: args.first)
}
