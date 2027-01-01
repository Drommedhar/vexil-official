import Foundation

enum BusyResolutionStrategy {
    case abort
    case hotHandoff
    case waitUntilIdle
    case force
}

struct DetectedEnvironment {
    var nodePath: String?
    var serviceInstalledVersion: String?
    var vsCodeCliPath: String?
    var vsCodeInstalledVersion: String?
    var helperPayloadPath: String?
    var vsCodePayloadPath: String?
    var launchAgentInstalled: Bool = false

    var hasHelperPayload: Bool { helperPayloadPath != nil }
    var hasVsCodePayload: Bool { vsCodePayloadPath != nil }
}

struct InstallPlan {
    var installService: Bool = true
    var installVsCode: Bool = true
    var createAppLauncher: Bool = true
    var startOnLogin: Bool = false
}

struct InstallProgress {
    let percent: Int
    let status: String
    let isWaitingForIdle: Bool
}

struct InstallResult {
    let succeeded: Bool
    let cancelled: Bool
    let summary: String
    let warnings: [String]
}

final class InstallerEngine {
    static let vsCodeExtensionId = "vexil.vexil-harness"
    static let launchAgentLabel = "com.vexil.service"

    let installDir: String
    let storageDir: String
    let payloadDir: String?

    init(installDir: String, storageDir: String, payloadDir: String? = nil) {
        self.installDir = URL(fileURLWithPath: installDir).standardizedFileURL.path
        self.storageDir = URL(fileURLWithPath: storageDir).standardizedFileURL.path
        self.payloadDir = payloadDir.map { URL(fileURLWithPath: $0).standardizedFileURL.path }
    }

    func detectEnvironment() -> DetectedEnvironment {
        var env = DetectedEnvironment()
        env.nodePath = Self.resolveNodePath()
        env.serviceInstalledVersion = readServiceInstalledVersion()
        env.vsCodeCliPath = Self.resolveVsCodeCli()
        env.helperPayloadPath = findPayload(named: "helper.zip")
        env.vsCodePayloadPath = findPayload(named: "vscode.vsix")
        env.launchAgentInstalled = FileManager.default.fileExists(atPath: Self.launchAgentPlistPath())

        if let codeCli = env.vsCodeCliPath {
            env.vsCodeInstalledVersion = Self.queryVsCodeExtensionVersion(codeCli)
        }
        return env
    }

    func execute(
        plan: InstallPlan,
        resolveBusy: ([WorkspaceSessionInfo]) -> BusyResolutionStrategy,
        log: (String) -> Void,
        progress: ((InstallProgress) -> Void)?,
        isCancelled: () -> Bool,
        isForceRequested: () -> Bool
    ) -> InstallResult {
        var warnings: [String] = []
        let env = detectEnvironment()

        func report(_ pct: Int, _ status: String, waiting: Bool = false) {
            progress?(InstallProgress(percent: pct, status: status, isWaitingForIdle: waiting))
        }

        report(5, "Inspecting running Vexil sessions…")
        log("Vexil macOS Installer v\(PayloadMeta.version)")

        var sessions = SessionInspector.querySessions(storageDir: storageDir)
        var workspacesToRestart = Array(
            Set(sessions.map { $0.workspace }.filter { !$0.isEmpty && FileManager.default.fileExists(atPath: $0) })
        )

        var busySessions = sessions.filter { $0.busy }
        var forceMode = false
        var handoffMode = false

        if !busySessions.isEmpty {
            log("Detected \(busySessions.count) busy Vexil workspace(s):")
            for b in busySessions {
                log("  • \(b.workspace) — \(b.formatSummary())")
            }

            let strategy = resolveBusy(busySessions)
            if strategy == .abort {
                log("Installation cancelled by user.")
                return InstallResult(succeeded: false, cancelled: true, summary: "Cancelled while workspaces were busy.", warnings: [])
            }

            if strategy == .hotHandoff {
                handoffMode = true
            } else if strategy == .force {
                forceMode = true
            } else if strategy == .waitUntilIdle {
                log("Waiting for all active Vexil sessions to finish and become idle…")
                var lastSummary = ""
                while true {
                    if isCancelled() {
                        return InstallResult(succeeded: false, cancelled: true, summary: "Cancelled by user.", warnings: [])
                    }
                    if isForceRequested() {
                        log("Force update requested by user.")
                        forceMode = true
                        break
                    }

                    sessions = SessionInspector.querySessions(storageDir: storageDir)
                    for w in sessions.map({ $0.workspace }) where !w.isEmpty && FileManager.default.fileExists(atPath: w) {
                        if !workspacesToRestart.contains(w) { workspacesToRestart.append(w) }
                    }

                    busySessions = sessions.filter { $0.busy }
                    if busySessions.isEmpty {
                        log("All Vexil sessions are now idle.")
                        break
                    }

                    let summary = busySessions.map {
                        "\(URL(fileURLWithPath: $0.workspace).lastPathComponent): \($0.formatSummary())"
                    }.joined(separator: "; ")
                    report(12, "Waiting until idle — \(summary)", waiting: true)
                    if summary != lastSummary {
                        log("Still busy: \(summary)")
                        lastSummary = summary
                    }
                    Thread.sleep(forTimeInterval: 2.0)
                }
            }
        }

        if isCancelled() {
            return InstallResult(succeeded: false, cancelled: true, summary: "Cancelled by user.", warnings: [])
        }

        // Before the LaunchAgent is unloaded, which ends a helper it started.
        if handoffMode {
            report(18, "Saving active agent sessions…")
            for s in sessions {
                log("Saving agents of \(s.workspace)…")
                if let error = SessionInspector.requestHandoff(s) {
                    return InstallResult(
                        succeeded: false,
                        cancelled: false,
                        summary: "Could not save the agents of \(s.workspace): \(error)",
                        warnings: warnings
                    )
                }
            }
        }

        // Stop existing LaunchAgent temporarily if installed so launchd doesn't respawn mid-update
        let plistPath = Self.launchAgentPlistPath()
        if FileManager.default.fileExists(atPath: plistPath) {
            _ = Self.runProcess("/bin/launchctl", ["unload", plistPath], cwd: NSHomeDirectory(), timeoutSec: 10)
        }

        // Stop running helper / tray processes cleanly
        let runningProcs = SessionInspector.findRunningVexilProcesses()
        if !sessions.isEmpty || !runningProcs.isEmpty {
            report(22, forceMode ? "Force-stopping running Vexil service & tray…" : "Stopping idle Vexil service & tray…")
            var pids = sessions.map { Int32($0.pid) }
            pids.append(contentsOf: runningProcs.map { $0.pid })

            if !forceMode {
                for s in sessions where !handoffMode {
                    log("Stopping session for \(s.workspace)…")
                    SessionInspector.requestGracefulShutdown(s)
                }
                SessionInspector.waitForProcessesToExit(pids: pids, timeoutMs: 10_000)
                if !SessionInspector.findRunningVexilProcesses().isEmpty {
                    SessionInspector.forceKillVexilProcesses(log: log)
                    Thread.sleep(forTimeInterval: 0.4)
                }
            } else {
                SessionInspector.forceKillVexilProcesses(log: log)
                SessionInspector.waitForProcessesToExit(pids: pids, timeoutMs: 6000)
                Thread.sleep(forTimeInterval: 0.4)
            }
        }

        var installedComponents: [String] = []
        var preferredVexilJs: String?
        let fm = FileManager.default

        // 1. Standalone Service & Menu Bar Tray
        if plan.installService {
            report(38, "Installing Vexil Service & Menu Bar Tray to \(installDir)…")
            guard let zipPath = env.helperPayloadPath else {
                return InstallResult(
                    succeeded: false,
                    cancelled: false,
                    summary: "Embedded helper.zip payload is missing from this installer build.",
                    warnings: warnings
                )
            }

            do {
                try fm.createDirectory(atPath: installDir, withIntermediateDirectories: true)
            } catch {
                return InstallResult(
                    succeeded: false,
                    cancelled: false,
                    summary: "Failed to create install folder \(installDir): \(error.localizedDescription)",
                    warnings: warnings
                )
            }

            let unzipRes = Self.runProcess("/usr/bin/unzip", ["-o", zipPath, "-d", installDir], cwd: installDir, timeoutSec: 60)
            if unzipRes.exitCode != 0 {
                return InstallResult(
                    succeeded: false,
                    cancelled: false,
                    summary: "Failed to extract helper payload: \(unzipRes.stdErr.trimmingCharacters(in: .whitespacesAndNewlines))",
                    warnings: warnings
                )
            }

            // Ensure VexilTray is executable
            let trayBin = URL(fileURLWithPath: installDir).appendingPathComponent("VexilTray").path
            if fm.fileExists(atPath: trayBin) {
                try? fm.setAttributes([.posixPermissions: 0o755], ofItemAtPath: trayBin)
            }

            let verFile = URL(fileURLWithPath: installDir).appendingPathComponent("version.txt").path
            try? PayloadMeta.version.write(toFile: verFile, atomically: true, encoding: .utf8)

            preferredVexilJs = URL(fileURLWithPath: installDir).appendingPathComponent("vexil.js").path
            createCliWrapper(nodePath: env.nodePath, log: log)

            log("Installed Vexil Service & Tray v\(PayloadMeta.version) to \(installDir)")
            installedComponents.append("Service & Menu Bar Tray")

            if plan.createAppLauncher {
                createAppBundleLauncher(log: log)
            }

            configureLaunchAgent(enable: plan.startOnLogin, nodePath: env.nodePath, log: log, warnings: &warnings)
        }

        // 2. VS Code Extension
        if plan.installVsCode {
            report(65, "Installing Visual Studio Code extension…")
            if env.vsCodeCliPath == nil {
                let msg = "VS Code CLI (`code`) was not found; skipped VS Code extension."
                warnings.append(msg)
                log("WARN: \(msg)")
            } else if env.vsCodePayloadPath == nil {
                let msg = "Embedded VS Code VSIX payload is missing; skipped."
                warnings.append(msg)
                log("WARN: \(msg)")
            } else if let codeCli = env.vsCodeCliPath, let vsixPath = env.vsCodePayloadPath {
                let res = Self.runProcess(codeCli, ["--install-extension", vsixPath, "--force"], cwd: NSHomeDirectory(), timeoutSec: 120)
                if !res.stdOut.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    log(res.stdOut.trimmingCharacters(in: .whitespacesAndNewlines))
                }
                if res.exitCode != 0 {
                    return InstallResult(
                        succeeded: false,
                        cancelled: false,
                        summary: "VS Code extension install failed (exit \(res.exitCode)): \(res.stdErr.trimmingCharacters(in: .whitespacesAndNewlines))",
                        warnings: warnings
                    )
                }
                log("Installed VS Code extension v\(PayloadMeta.version).")
                installedComponents.append("VS Code Extension")

                if preferredVexilJs == nil {
                    let loc = Self.runProcess(codeCli, ["--locate-extension", Self.vsCodeExtensionId], cwd: NSHomeDirectory(), timeoutSec: 15)
                    let locDir = loc.stdOut.trimmingCharacters(in: .whitespacesAndNewlines)
                    let candidate = URL(fileURLWithPath: locDir).appendingPathComponent("dist/vexil.js").path
                    if !locDir.isEmpty && fm.fileExists(atPath: candidate) {
                        preferredVexilJs = candidate
                    }
                }
            }
        }

        if !installedComponents.isEmpty {
            installCaveman(home: NSHomeDirectory(), log: log, warnings: &warnings)
        }

        // 3. Restart previously active workspaces on the updated service
        if !workspacesToRestart.isEmpty, let vexilJs = preferredVexilJs, let nodePath = env.nodePath {
            report(88, "Restarting \(workspacesToRestart.count) Vexil workspace session(s)…")
            for ws in workspacesToRestart {
                log("Restarting workspace helper: \(ws)")
                let res = Self.runProcess(
                    nodePath,
                    [vexilJs, "start", ws, storageDir],
                    cwd: URL(fileURLWithPath: vexilJs).deletingLastPathComponent().path,
                    timeoutSec: 25
                )
                if res.exitCode != 0 {
                    let warn = "Could not restart workspace \(ws): \(res.stdErr.trimmingCharacters(in: .whitespacesAndNewlines))"
                    warnings.append(warn)
                    log("WARN: \(warn)")
                }
            }
        } else if plan.startOnLogin, let vexilJs = preferredVexilJs, let nodePath = env.nodePath {
            report(92, "Starting Vexil background service…")
            let res = Self.runProcess(
                nodePath,
                [vexilJs, "daemon", storageDir],
                cwd: URL(fileURLWithPath: vexilJs).deletingLastPathComponent().path,
                timeoutSec: 20
            )
            if res.exitCode == 0 {
                log("Started Vexil background service.")
            }
        }

        report(100, warnings.isEmpty ? "Installation complete" : "Completed with warnings")
        let summaryText = installedComponents.isEmpty
            ? "No components were installed."
            : "Installed/updated: \(installedComponents.joined(separator: ", ")) (v\(PayloadMeta.version))."
        log(summaryText)

        return InstallResult(succeeded: true, cancelled: false, summary: summaryText, warnings: warnings)
    }

    private func installCaveman(home: String, log: (String) -> Void, warnings: inout [String]) {
        let fm = FileManager.default
        guard let source = findPayload(named: "caveman") else {
            warnings.append("Caveman skill missing from installer payload.")
            return
        }
        for root in [".agents", ".claude"] {
            let dir = URL(fileURLWithPath: home).appendingPathComponent("\(root)/skills/caveman")
            if fm.fileExists(atPath: dir.appendingPathComponent("SKILL.md").path) { continue }
            do {
                try fm.createDirectory(at: dir, withIntermediateDirectories: true)
                for file in ["LICENSE", "SKILL.md"] {
                    let target = dir.appendingPathComponent(file)
                    if !fm.fileExists(atPath: target.path) {
                        try fm.copyItem(at: URL(fileURLWithPath: source).appendingPathComponent(file), to: target)
                    }
                }
                log("Installed Caveman in \(dir.path)")
            } catch {
                let warning = "Could not install Caveman in \(dir.path): \(error.localizedDescription)"
                warnings.append(warning)
                log(warning)
            }
        }
    }

    private func readServiceInstalledVersion() -> String? {
        let verFile = URL(fileURLWithPath: installDir).appendingPathComponent("version.txt").path
        if let ver = try? String(contentsOfFile: verFile, encoding: .utf8) {
            let trimmed = ver.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty { return trimmed }
        }
        let helperJs = URL(fileURLWithPath: installDir).appendingPathComponent("helper.js").path
        if FileManager.default.fileExists(atPath: helperJs) {
            return "installed (version unknown)"
        }
        return nil
    }

    private func findPayload(named filename: String) -> String? {
        let fm = FileManager.default
        var candidates: [String] = []
        if let dir = payloadDir {
            candidates.append(URL(fileURLWithPath: dir).appendingPathComponent(filename).path)
        }
        if let resURL = Bundle.main.resourceURL {
            candidates.append(resURL.appendingPathComponent("Payloads/\(filename)").path)
            candidates.append(resURL.appendingPathComponent(filename).path)
        }
        let execDir = URL(fileURLWithPath: CommandLine.arguments.first ?? ".").resolvingSymlinksInPath().deletingLastPathComponent()
        candidates.append(execDir.appendingPathComponent("Payloads/\(filename)").path)
        candidates.append(execDir.deletingLastPathComponent().appendingPathComponent("Resources/Payloads/\(filename)").path)
        for path in candidates {
            if fm.fileExists(atPath: path) { return path }
        }
        return nil
    }

    private func createCliWrapper(nodePath: String?, log: (String) -> Void) {
        let fm = FileManager.default
        let wrapperPath = URL(fileURLWithPath: installDir).appendingPathComponent("vexil").path
        let nodeCmd = nodePath ?? "node"
        let script = """
        #!/bin/sh
        exec "\(nodeCmd)" "\(installDir)/vexil.js" "$@"
        """
        do {
            try script.write(toFile: wrapperPath, atomically: true, encoding: .utf8)
            try fm.setAttributes([.posixPermissions: 0o755], ofItemAtPath: wrapperPath)

            let localBin = "\(NSHomeDirectory())/.local/bin"
            try? fm.createDirectory(atPath: localBin, withIntermediateDirectories: true)
            let linkPath = "\(localBin)/vexil"
            try? fm.removeItem(atPath: linkPath)
            try fm.createSymbolicLink(atPath: linkPath, withDestinationPath: wrapperPath)
            log("Installed `vexil` CLI wrapper at \(linkPath)")
        } catch {
            log("NOTE: Created CLI wrapper at \(wrapperPath) (could not symlink into ~/.local/bin).")
        }
    }

    private func createAppBundleLauncher(log: (String) -> Void) {
        let fm = FileManager.default
        let appsDir = "\(NSHomeDirectory())/Applications"
        let appURL = URL(fileURLWithPath: appsDir).appendingPathComponent("Vexil.app")
        let contentsURL = appURL.appendingPathComponent("Contents")
        let macOSURL = contentsURL.appendingPathComponent("MacOS")
        let resURL = contentsURL.appendingPathComponent("Resources")

        do {
            try fm.createDirectory(at: macOSURL, withIntermediateDirectories: true)
            try fm.createDirectory(at: resURL, withIntermediateDirectories: true)

            let plist = """
            <?xml version="1.0" encoding="UTF-8"?>
            <!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
            <plist version="1.0">
            <dict>
                <key>CFBundleExecutable</key>
                <string>VexilLauncher</string>
                <key>CFBundleIdentifier</key>
                <string>com.vexil.launcher</string>
                <key>CFBundleName</key>
                <string>Vexil</string>
                <key>CFBundlePackageType</key>
                <string>APPL</string>
                <key>CFBundleShortVersionString</key>
                <string>\(PayloadMeta.version)</string>
                <key>CFBundleIconFile</key>
                <string>vexil</string>
                <key>LSUIElement</key>
                <true/>
            </dict>
            </plist>
            """
            try plist.write(to: contentsURL.appendingPathComponent("Info.plist"), atomically: true, encoding: .utf8)

            let launcherScript = """
            #!/bin/sh
            exec "\(installDir)/VexilTray" "$@"
            """
            let launcherFile = macOSURL.appendingPathComponent("VexilLauncher")
            try launcherScript.write(to: launcherFile, atomically: true, encoding: .utf8)
            try fm.setAttributes([.posixPermissions: 0o755], ofItemAtPath: launcherFile.path)

            if let icnsURL = Bundle.main.resourceURL?.appendingPathComponent("vexil.icns"),
               fm.fileExists(atPath: icnsURL.path) {
                let dest = resURL.appendingPathComponent("vexil.icns")
                try? fm.removeItem(at: dest)
                try? fm.copyItem(at: icnsURL, to: dest)
            }

            if let identity = Self.resolveSigningIdentity() {
                let signRes = Self.runProcess(
                    "/usr/bin/codesign",
                    ["--force", "--deep", "--timestamp", "--sign", identity, appURL.path],
                    cwd: appsDir,
                    timeoutSec: 30
                )
                if signRes.exitCode == 0 {
                    log("Signed Applications launcher with developer certificate (\(identity.prefix(8))…).")
                }
            } else {
                _ = Self.runProcess(
                    "/usr/bin/codesign",
                    ["--force", "--deep", "--sign", "-", appURL.path],
                    cwd: appsDir,
                    timeoutSec: 30
                )
            }

            log("Created Applications launcher: \(appURL.path)")
        } catch {
            log("WARN: Could not create ~/Applications/Vexil.app: \(error.localizedDescription)")
        }
    }

    private static func resolveSigningIdentity() -> String? {
        if let envId = ProcessInfo.processInfo.environment["VEXIL_CODESIGN_IDENTITY"], !envId.isEmpty {
            return envId
        }
        let res = runProcess("/usr/bin/security", ["find-identity", "-v", "-p", "codesigning"], cwd: NSHomeDirectory(), timeoutSec: 8)
        guard res.exitCode == 0 else { return nil }
        let lines = res.stdOut.split(separator: "\n").map(String.init)
        func pick(_ needle: String) -> String? {
            for line in lines {
                guard line.localizedCaseInsensitiveContains(needle) else { continue }
                let parts = line.split(whereSeparator: { $0.isWhitespace })
                if parts.count >= 2, parts[1].count == 40 {
                    return String(parts[1])
                }
            }
            return nil
        }
        return pick("Developer ID Application") ?? pick("Apple Development")
    }

    private func configureLaunchAgent(
        enable: Bool,
        nodePath: String?,
        log: (String) -> Void,
        warnings: inout [String]
    ) {
        let fm = FileManager.default
        let plistPath = Self.launchAgentPlistPath()
        if !enable {
            if fm.fileExists(atPath: plistPath) {
                _ = Self.runProcess("/bin/launchctl", ["unload", plistPath], cwd: NSHomeDirectory(), timeoutSec: 10)
                try? fm.removeItem(atPath: plistPath)
                log("Disabled automatic Vexil Service startup on macOS login.")
            }
            return
        }

        guard let nodeBin = nodePath else {
            let msg = "Node.js not found; could not configure macOS Login LaunchAgent."
            warnings.append(msg)
            log("WARN: \(msg)")
            return
        }

        do {
            let agentsDir = URL(fileURLWithPath: plistPath).deletingLastPathComponent().path
            try fm.createDirectory(atPath: agentsDir, withIntermediateDirectories: true)
            let helperJs = URL(fileURLWithPath: installDir).appendingPathComponent("helper.js").path
            let logPath = URL(fileURLWithPath: storageDir).appendingPathComponent("daemon.log").path
            try fm.createDirectory(atPath: storageDir, withIntermediateDirectories: true)

            let plist = """
            <?xml version="1.0" encoding="UTF-8"?>
            <!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
            <plist version="1.0">
            <dict>
                <key>Label</key>
                <string>\(Self.launchAgentLabel)</string>
                <key>ProgramArguments</key>
                <array>
                    <string>\(nodeBin)</string>
                    <string>\(helperJs)</string>
                    <string>--daemon</string>
                    <string>\(storageDir)</string>
                </array>
                <key>WorkingDirectory</key>
                <string>\(storageDir)</string>
                <key>EnvironmentVariables</key>
                <dict>
                    <key>PATH</key>
                    <string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:\(NSHomeDirectory())/.local/bin</string>
                </dict>
                <key>RunAtLoad</key>
                <true/>
                <key>KeepAlive</key>
                <dict>
                    <key>SuccessfulExit</key>
                    <false/>
                </dict>
                <key>StandardOutPath</key>
                <string>\(logPath)</string>
                <key>StandardErrorPath</key>
                <string>\(logPath)</string>
            </dict>
            </plist>
            """
            try plist.write(toFile: plistPath, atomically: true, encoding: .utf8)
            _ = Self.runProcess("/bin/launchctl", ["load", "-w", plistPath], cwd: NSHomeDirectory(), timeoutSec: 10)
            log("Enabled macOS LaunchAgent (\(plistPath)) to run Vexil Service on login.")
        } catch {
            let msg = "Could not install LaunchAgent: \(error.localizedDescription)"
            warnings.append(msg)
            log("WARN: \(msg)")
        }
    }

    static func launchAgentPlistPath() -> String {
        "\(NSHomeDirectory())/Library/LaunchAgents/\(launchAgentLabel).plist"
    }

    static func resolveNodePath() -> String? {
        let fm = FileManager.default
        let home = NSHomeDirectory()
        var candidates: [String] = []
        if let pathEnv = ProcessInfo.processInfo.environment["PATH"] {
            for dir in pathEnv.split(separator: ":") {
                candidates.append(URL(fileURLWithPath: String(dir)).appendingPathComponent("node").path)
            }
        }
        candidates.append(contentsOf: [
            "/opt/homebrew/bin/node",
            "/usr/local/bin/node",
            "\(home)/.volta/bin/node",
            "\(home)/.asdf/shims/node",
            "\(home)/.local/bin/node",
        ])
        let nvmRoot = "\(home)/.nvm/versions/node"
        if let versions = try? fm.contentsOfDirectory(atPath: nvmRoot) {
            for ver in versions.sorted(by: { $0.compare($1, options: .numeric) == .orderedDescending }) {
                candidates.append("\(nvmRoot)/\(ver)/bin/node")
            }
        }
        for c in candidates {
            if fm.isExecutableFile(atPath: c) { return c }
        }
        return nil
    }

    static func resolveVsCodeCli() -> String? {
        let fm = FileManager.default
        let home = NSHomeDirectory()
        var candidates: [String] = []
        if let pathEnv = ProcessInfo.processInfo.environment["PATH"] {
            for dir in pathEnv.split(separator: ":") {
                candidates.append(URL(fileURLWithPath: String(dir)).appendingPathComponent("code").path)
            }
        }
        candidates.append(contentsOf: [
            "/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code",
            "\(home)/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code",
            "/opt/homebrew/bin/code",
            "/usr/local/bin/code",
        ])
        for c in candidates {
            if fm.isExecutableFile(atPath: c) { return c }
        }
        return nil
    }

    private static func queryVsCodeExtensionVersion(_ codeCli: String) -> String? {
        let res = runProcess(codeCli, ["--list-extensions", "--show-versions"], cwd: NSHomeDirectory(), timeoutSec: 12)
        guard res.exitCode == 0 else { return nil }
        for raw in res.stdOut.split(separator: "\n") {
            let line = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            if line.lowercased().hasPrefix("\(vsCodeExtensionId)@") {
                return String(line.dropFirst(vsCodeExtensionId.count + 1))
            }
        }
        return nil
    }

    static func runProcess(
        _ executable: String,
        _ args: [String],
        cwd: String,
        timeoutSec: Double
    ) -> (exitCode: Int32, stdOut: String, stdErr: String) {
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: executable)
        proc.arguments = args
        if FileManager.default.fileExists(atPath: cwd) {
            proc.currentDirectoryURL = URL(fileURLWithPath: cwd)
        }
        let outPipe = Pipe()
        let errPipe = Pipe()
        proc.standardOutput = outPipe
        proc.standardError = errPipe

        do {
            try proc.run()
        } catch {
            return (-1, "", error.localizedDescription)
        }

        let sem = DispatchSemaphore(value: 0)
        proc.terminationHandler = { _ in sem.signal() }
        if sem.wait(timeout: .now() + timeoutSec) == .timedOut {
            proc.terminate()
            return (-1, "", "Process timed out after \(Int(timeoutSec))s")
        }

        let outData = outPipe.fileHandleForReading.readDataToEndOfFile()
        let errData = errPipe.fileHandleForReading.readDataToEndOfFile()
        return (
            proc.terminationStatus,
            String(data: outData, encoding: .utf8) ?? "",
            String(data: errData, encoding: .utf8) ?? ""
        )
    }
}
