import Cocoa
import Foundation

final class InstallerWindowController: NSObject, NSApplicationDelegate, NSWindowDelegate {
    private let cliOptions: CliOptions
    private var window: NSWindow!

    private var chkService: NSButton!
    private var lblServiceStatus: NSTextField!
    private var txtInstallDir: NSTextField!
    private var btnBrowse: NSButton!
    private var chkVsCode: NSButton!
    private var lblVsCodeStatus: NSTextField!
    private var chkAppLauncher: NSButton!
    private var chkStartup: NSButton!
    private var lblStatus: NSTextField!
    private var progressBar: NSProgressIndicator!
    private var txtLog: NSTextView!
    private var btnForceNow: NSButton!
    private var btnInstall: NSButton!
    private var btnCancel: NSButton!

    private var isRunning = false
    private var completed = false
    private var cancelled = false
    private var forceRequested = false
    var exitCode: Int32 = 0

    init(options: CliOptions) {
        self.cliOptions = options
        super.init()
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        buildUI()
        NSApp.activate(ignoringOtherApps: true)
        window.makeKeyAndOrderFront(nil)
        refreshDetection()
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        true
    }

    private func buildUI() {
        let width: CGFloat = 620
        let height: CGFloat = 560
        let rect = NSRect(x: 0, y: 0, width: width, height: height)

        window = NSWindow(
            contentRect: rect,
            styleMask: [.titled, .closable, .miniaturizable],
            backing: .buffered,
            defer: false
        )
        window.title = "Vexil Setup — v\(PayloadMeta.version)"
        window.center()
        window.delegate = self
        window.appearance = NSAppearance(named: .darkAqua)
        window.backgroundColor = NSColor(calibratedRed: 0.11, green: 0.11, blue: 0.125, alpha: 1.0)

        let root = NSView(frame: rect)
        window.contentView = root

        // Header banner
        let header = NSView(frame: NSRect(x: 0, y: height - 78, width: width, height: 78))
        header.wantsLayer = true
        header.layer?.backgroundColor = NSColor(calibratedRed: 0.145, green: 0.145, blue: 0.165, alpha: 1.0).cgColor
        root.addSubview(header)

        let logoView = NSImageView(frame: NSRect(x: 20, y: 17, width: 44, height: 44))
        logoView.imageScaling = .scaleProportionallyUpOrDown
        if let resURL = Bundle.main.resourceURL?.appendingPathComponent("vexil.png"),
           let img = NSImage(contentsOf: resURL) {
            logoView.image = img
        }
        header.addSubview(logoView)

        let title = makeLabel("Vexil Agent Harness  v\(PayloadMeta.version)", size: 16, bold: true, color: .white)
        title.frame = NSRect(x: 76, y: 42, width: 520, height: 22)
        header.addSubview(title)

        let subtitle = makeLabel("Install or update the Vexil background service, macOS menu bar tray, and VS Code extension.", size: 12, bold: false, color: NSColor(white: 0.72, alpha: 1))
        subtitle.frame = NSRect(x: 76, y: 18, width: 520, height: 18)
        header.addSubview(subtitle)

        // Components box
        let compBox = NSBox(frame: NSRect(x: 20, y: 274, width: width - 40, height: 194))
        compBox.title = "Components"
        root.addSubview(compBox)

        let boxContent = compBox.contentView!
        let bw = boxContent.bounds.width

        chkService = NSButton(checkboxWithTitle: "Vexil Background Service & Menu Bar Tray", target: nil, action: nil)
        chkService.state = cliOptions.installService ? .on : .off
        chkService.font = .boldSystemFont(ofSize: 13)
        chkService.frame = NSRect(x: 12, y: 138, width: bw - 24, height: 20)
        boxContent.addSubview(chkService)

        lblServiceStatus = makeLabel("Checking…", size: 11.5, bold: false, color: NSColor(white: 0.68, alpha: 1))
        lblServiceStatus.frame = NSRect(x: 32, y: 118, width: bw - 44, height: 16)
        boxContent.addSubview(lblServiceStatus)

        let lblDir = makeLabel("Install folder:", size: 12, bold: false, color: NSColor(white: 0.78, alpha: 1))
        lblDir.frame = NSRect(x: 32, y: 88, width: 86, height: 20)
        boxContent.addSubview(lblDir)

        txtInstallDir = NSTextField(string: cliOptions.installDir)
        txtInstallDir.frame = NSRect(x: 120, y: 86, width: bw - 216, height: 24)
        txtInstallDir.font = .systemFont(ofSize: 12)
        boxContent.addSubview(txtInstallDir)

        btnBrowse = NSButton(title: "Browse…", target: self, action: #selector(onBrowseClick))
        btnBrowse.bezelStyle = .rounded
        btnBrowse.frame = NSRect(x: bw - 90, y: 83, width: 78, height: 28)
        boxContent.addSubview(btnBrowse)

        chkVsCode = NSButton(checkboxWithTitle: "Visual Studio Code Extension", target: nil, action: nil)
        chkVsCode.state = cliOptions.installVsCode ? .on : .off
        chkVsCode.font = .boldSystemFont(ofSize: 13)
        chkVsCode.frame = NSRect(x: 12, y: 46, width: bw - 24, height: 20)
        boxContent.addSubview(chkVsCode)

        lblVsCodeStatus = makeLabel("Checking…", size: 11.5, bold: false, color: NSColor(white: 0.68, alpha: 1))
        lblVsCodeStatus.frame = NSRect(x: 32, y: 24, width: bw - 44, height: 16)
        boxContent.addSubview(lblVsCodeStatus)

        // Options checkboxes
        chkAppLauncher = NSButton(checkboxWithTitle: "Create ~/Applications/Vexil.app launcher", target: nil, action: nil)
        chkAppLauncher.state = cliOptions.createAppLauncher ? .on : .off
        chkAppLauncher.frame = NSRect(x: 24, y: 244, width: 290, height: 20)
        root.addSubview(chkAppLauncher)

        chkStartup = NSButton(checkboxWithTitle: "Start Vexil Service on macOS login (LAN ready)", target: nil, action: nil)
        chkStartup.state = cliOptions.startOnLogin ? .on : .off
        chkStartup.frame = NSRect(x: 24, y: 220, width: 420, height: 20)
        root.addSubview(chkStartup)

        // Status & Progress
        lblStatus = makeLabel("Ready to install or update.", size: 12, bold: false, color: NSColor(calibratedRed: 0.82, green: 0.89, blue: 0.96, alpha: 1))
        lblStatus.frame = NSRect(x: 20, y: 192, width: width - 40, height: 18)
        root.addSubview(lblStatus)

        progressBar = NSProgressIndicator(frame: NSRect(x: 20, y: 172, width: width - 40, height: 14))
        progressBar.isIndeterminate = false
        progressBar.minValue = 0
        progressBar.maxValue = 100
        progressBar.doubleValue = 0
        root.addSubview(progressBar)

        // Log output
        let scroll = NSScrollView(frame: NSRect(x: 20, y: 58, width: width - 40, height: 106))
        scroll.hasVerticalScroller = true
        scroll.borderType = .bezelBorder
        txtLog = NSTextView(frame: scroll.bounds)
        txtLog.isEditable = false
        txtLog.font = NSFont.monospacedSystemFont(ofSize: 11, weight: .regular)
        txtLog.backgroundColor = NSColor(calibratedRed: 0.07, green: 0.07, blue: 0.08, alpha: 1.0)
        txtLog.textColor = NSColor(calibratedRed: 0.82, green: 0.86, blue: 0.88, alpha: 1.0)
        txtLog.autoresizingMask = [.width]
        scroll.documentView = txtLog
        root.addSubview(scroll)

        // Footer buttons
        btnForceNow = NSButton(title: "Force Now", target: self, action: #selector(onForceNowClick))
        btnForceNow.bezelStyle = .rounded
        btnForceNow.frame = NSRect(x: width - 344, y: 16, width: 100, height: 32)
        btnForceNow.isHidden = true
        root.addSubview(btnForceNow)

        btnInstall = NSButton(title: "Install / Update", target: self, action: #selector(onInstallClick))
        btnInstall.bezelStyle = .rounded
        btnInstall.keyEquivalent = "\r"
        btnInstall.frame = NSRect(x: width - 236, y: 16, width: 126, height: 32)
        root.addSubview(btnInstall)

        btnCancel = NSButton(title: "Close", target: self, action: #selector(onCancelClick))
        btnCancel.bezelStyle = .rounded
        btnCancel.frame = NSRect(x: width - 102, y: 16, width: 82, height: 32)
        root.addSubview(btnCancel)
    }

    private func makeLabel(_ text: String, size: CGFloat, bold: Bool, color: NSColor) -> NSTextField {
        let lbl = NSTextField(labelWithString: text)
        lbl.font = bold ? .boldSystemFont(ofSize: size) : .systemFont(ofSize: size)
        lbl.textColor = color
        lbl.lineBreakMode = .byTruncatingTail
        return lbl
    }

    private func refreshDetection() {
        let installDir = txtInstallDir.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !installDir.isEmpty else { return }

        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            guard let self = self else { return }
            let engine = InstallerEngine(
                installDir: installDir,
                storageDir: self.cliOptions.storageDir,
                payloadDir: self.cliOptions.payloadDir
            )
            let env = engine.detectEnvironment()

            DispatchQueue.main.async {
                if let ver = env.serviceInstalledVersion {
                    self.lblServiceStatus.stringValue = "Installed: v\(ver)  →  v\(PayloadMeta.version)"
                } else {
                    self.lblServiceStatus.stringValue = "Not installed  →  v\(PayloadMeta.version)"
                }
                self.chkService.isEnabled = env.hasHelperPayload

                if env.vsCodeCliPath != nil && env.hasVsCodePayload {
                    if let ver = env.vsCodeInstalledVersion {
                        self.lblVsCodeStatus.stringValue = "Installed: v\(ver)  →  v\(PayloadMeta.version)"
                    } else {
                        self.lblVsCodeStatus.stringValue = "VS Code detected (not installed)  →  v\(PayloadMeta.version)"
                    }
                    self.chkVsCode.isEnabled = true
                } else {
                    self.lblVsCodeStatus.stringValue = env.vsCodeCliPath == nil
                        ? "VS Code CLI (`code`) not detected on this Mac."
                        : "VS Code extension payload not bundled."
                    self.chkVsCode.state = .off
                    self.chkVsCode.isEnabled = false
                }

                if env.launchAgentInstalled && !self.cliOptions.startOnLogin {
                    self.chkStartup.state = .on
                }

                if env.nodePath == nil {
                    self.appendLog("NOTE: Node.js 20+ was not found on PATH or in Homebrew. Install Node.js 20+ to run Vexil.")
                }
            }
        }
    }

    @objc private func onBrowseClick() {
        let panel = NSOpenPanel()
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.allowsMultipleSelection = false
        panel.directoryURL = URL(fileURLWithPath: txtInstallDir.stringValue)
        if panel.runModal() == .OK, let url = panel.url {
            txtInstallDir.stringValue = url.path
            refreshDetection()
        }
    }

    @objc private func onForceNowClick() {
        forceRequested = true
        btnForceNow.isEnabled = false
        appendLog("Force update requested — terminating running Vexil processes…")
    }

    @objc private func onCancelClick() {
        if isRunning {
            cancelled = true
            btnCancel.isEnabled = false
            appendLog("Cancelling…")
        } else {
            window.close()
        }
    }

    @objc private func onInstallClick() {
        if completed {
            window.close()
            return
        }
        guard !isRunning else { return }

        let plan = InstallPlan(
            installService: chkService.state == .on,
            installVsCode: chkVsCode.state == .on,
            createAppLauncher: chkAppLauncher.state == .on,
            startOnLogin: chkStartup.state == .on
        )
        if !plan.installService && !plan.installVsCode {
            let alert = NSAlert()
            alert.messageText = "Vexil Setup"
            alert.informativeText = "Select at least one component to install or update."
            alert.runModal()
            return
        }

        setRunningState(true)
        txtLog.string = ""
        progressBar.doubleValue = 0
        cancelled = false
        forceRequested = false

        let installDir = txtInstallDir.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
        let engine = InstallerEngine(
            installDir: installDir,
            storageDir: cliOptions.storageDir,
            payloadDir: cliOptions.payloadDir
        )

        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            guard let self = self else { return }
            let result = engine.execute(
                plan: plan,
                resolveBusy: { busy in self.promptBusyResolution(busy) },
                log: { line in
                    DispatchQueue.main.async { self.appendLog(line) }
                },
                progress: { p in
                    DispatchQueue.main.async {
                        self.progressBar.doubleValue = Double(max(0, min(100, p.percent)))
                        self.lblStatus.stringValue = p.status
                        self.btnForceNow.isHidden = !p.isWaitingForIdle
                        self.btnForceNow.isEnabled = p.isWaitingForIdle && !self.forceRequested
                    }
                },
                isCancelled: { self.cancelled },
                isForceRequested: { self.forceRequested }
            )

            DispatchQueue.main.async {
                if result.cancelled {
                    self.exitCode = 2
                    self.lblStatus.stringValue = "Cancelled."
                    self.setRunningState(false)
                    return
                }
                self.exitCode = result.succeeded ? 0 : 1
                self.completed = result.succeeded
                self.btnForceNow.isHidden = true
                self.btnCancel.isEnabled = true
                self.btnCancel.title = "Close"
                self.btnInstall.isEnabled = true
                self.btnInstall.title = result.succeeded ? "Finish" : "Retry"
                self.isRunning = false

                let alert = NSAlert()
                if !result.succeeded {
                    alert.alertStyle = .critical
                    alert.messageText = "Vexil Setup Failed"
                    alert.informativeText = result.summary
                } else if !result.warnings.isEmpty {
                    alert.alertStyle = .warning
                    alert.messageText = "Vexil Setup Completed with Warnings"
                    alert.informativeText = result.summary + "\n\nWarnings:\n• " + result.warnings.joined(separator: "\n• ")
                } else {
                    alert.alertStyle = .informational
                    alert.messageText = "Vexil Setup Complete"
                    alert.informativeText = result.summary + "\n\nReload any open VS Code window to pick up the updated extension."
                }
                alert.runModal()
                self.refreshDetection()
            }
        }
    }

    private func promptBusyResolution(_ busySessions: [WorkspaceSessionInfo]) -> BusyResolutionStrategy {
        if cliOptions.handoff { return .hotHandoff }
        if cliOptions.force { return .force }
        if cliOptions.wait { return .waitUntilIdle }

        var chosen: BusyResolutionStrategy = .abort
        DispatchQueue.main.sync {
            let alert = NSAlert()
            alert.alertStyle = .warning
            alert.messageText = "Active Vexil Agents Detected"
            let details = busySessions.map { "• \($0.workspace)\n  \($0.formatSummary())" }.joined(separator: "\n\n")
            alert.informativeText = "Vexil currently has active work running in \(busySessions.count) workspace(s):\n\n\(details)\n\nHow would you like to proceed?"
            alert.addButton(withTitle: "Hot Update (Agents Continue)")
            alert.addButton(withTitle: "Wait Until Idle")
            alert.addButton(withTitle: "Force Stop & Update")
            alert.addButton(withTitle: "Cancel")
            let resp = alert.runModal()
            if resp == .alertFirstButtonReturn {
                chosen = .hotHandoff
            } else if resp == .alertSecondButtonReturn {
                chosen = .waitUntilIdle
            } else if resp == .alertThirdButtonReturn {
                chosen = .force
            } else {
                chosen = .abort
            }
        }
        return chosen
    }

    private func setRunningState(_ running: Bool) {
        isRunning = running
        chkService.isEnabled = !running
        chkVsCode.isEnabled = !running
        chkAppLauncher.isEnabled = !running
        chkStartup.isEnabled = !running
        txtInstallDir.isEnabled = !running
        btnBrowse.isEnabled = !running
        btnInstall.isEnabled = !running
        btnCancel.isEnabled = true
        btnCancel.title = running ? "Cancel" : "Close"
        btnForceNow.isHidden = true
        btnForceNow.isEnabled = true
    }

    private func appendLog(_ line: String) {
        let df = DateFormatter()
        df.dateFormat = "HH:mm:ss"
        let stamped = "[\(df.string(from: Date()))] \(line)\n"
        txtLog.textStorage?.append(NSAttributedString(string: stamped, attributes: [
            .font: NSFont.monospacedSystemFont(ofSize: 11, weight: .regular),
            .foregroundColor: NSColor(calibratedRed: 0.82, green: 0.86, blue: 0.88, alpha: 1.0),
        ]))
        txtLog.scrollToEndOfDocument(nil)
    }
}
