import Cocoa
import Foundation

struct CliOptions {
    var showHelp = false
    var checkOnly = false
    var quiet = false
    var wait = false
    var force = false
    var handoff = false
    var installService = true
    var installVsCode = true
    var createAppLauncher = true
    var startOnLogin = false
    var installDir = SessionInspector.defaultInstallDir()
    var storageDir = SessionInspector.defaultStorageDir()
    var payloadDir: String?

    static func parse(_ args: [String]) -> CliOptions {
        var opts = CliOptions()
        var i = 0
        while i < args.count {
            let arg = args[i]
            switch arg.lowercased() {
            case "-h", "--help":
                opts.showHelp = true
            case "--check":
                opts.checkOnly = true
            case "--quiet":
                opts.quiet = true
            case "--wait":
                opts.wait = true
            case "--handoff":
                opts.handoff = true
            case "--force":
                opts.force = true
            case "--no-service":
                opts.installService = false
            case "--no-vscode":
                opts.installVsCode = false
            case "--no-app":
                opts.createAppLauncher = false
            case "--startup":
                opts.startOnLogin = true
            case "--install-dir":
                if i + 1 < args.count {
                    i += 1
                    opts.installDir = URL(fileURLWithPath: args[i]).standardizedFileURL.path
                }
            case "--storage":
                if i + 1 < args.count {
                    i += 1
                    opts.storageDir = URL(fileURLWithPath: args[i]).standardizedFileURL.path
                }
            case "--payload-dir":
                if i + 1 < args.count {
                    i += 1
                    opts.payloadDir = URL(fileURLWithPath: args[i]).standardizedFileURL.path
                }
            default:
                break
            }
            i += 1
        }
        return opts
    }
}

func runCli(_ opts: CliOptions) -> Int32 {
    if opts.showHelp {
        print("Vexil macOS Installer v\(PayloadMeta.version)")
        print("Usage: VexilSetup [options]")
        print("  --check              Inspect installed versions and active sessions without modifying anything")
        print("  --quiet              Run headless installation without GUI")
        print("  --wait               Wait until all running Vexil sessions are idle before updating")
        print("  --handoff            Save running agents, update, and continue them afterwards")
        print("  --force              Force-stop running Vexil sessions and update immediately")
        print("  --no-service         Skip installing standalone Vexil service & menu bar tray")
        print("  --no-vscode          Skip installing VS Code extension")
        print("  --no-app             Skip creating ~/Applications/Vexil.app launcher")
        print("  --startup            Install macOS LaunchAgent to run Vexil Service on login")
        print("  --install-dir DIR    Override service install folder (default: ~/Library/Application Support/Vexil)")
        print("  --storage DIR        Override Vexil helper storage folder")
        print("  --payload-dir DIR    Override directory containing helper.zip & vscode.vsix")
        return 0
    }

    let engine = InstallerEngine(
        installDir: opts.installDir,
        storageDir: opts.storageDir,
        payloadDir: opts.payloadDir
    )
    let env = engine.detectEnvironment()

    if opts.checkOnly {
        print("Vexil macOS Installer v\(PayloadMeta.version)")
        print("Service & Tray:  \(env.serviceInstalledVersion ?? "not installed") (\(opts.installDir))")
        print("VS Code:         \(env.vsCodeCliPath != nil ? (env.vsCodeInstalledVersion ?? "not installed") : "VS Code not found")")
        print("LaunchAgent:     \(env.launchAgentInstalled ? "enabled" : "disabled")")
        print("Node.js:         \(env.nodePath ?? "not found")")
        let sessions = SessionInspector.querySessions(storageDir: opts.storageDir)
        print("Active sessions: \(sessions.count)")
        for s in sessions {
            print("  - \(s.workspace) (PID \(s.pid), busy=\(s.busy), agents=\(s.activeAgents.count), pending=\(s.pendingCount), queued=\(s.queuedCount))")
        }
        return 0
    }

    let plan = InstallPlan(
        installService: opts.installService,
        installVsCode: opts.installVsCode && env.vsCodeCliPath != nil,
        createAppLauncher: opts.createAppLauncher && opts.installService,
        startOnLogin: opts.startOnLogin
    )

    let strategy: BusyResolutionStrategy = opts.handoff ? .hotHandoff : opts.force ? .force : (opts.wait ? .waitUntilIdle : .abort)
    let result = engine.execute(
        plan: plan,
        resolveBusy: { busySessions in
            if strategy != .abort { return strategy }
            fputs("Vexil has active work in progress:\n", stderr)
            for s in busySessions {
                fputs("  - \(s.workspace): \(s.formatSummary())\n", stderr)
            }
            fputs("Re-run with --handoff to update now and continue the agents afterwards, --wait to wait until idle, or --force to stop active runs immediately.\n", stderr)
            return .abort
        },
        log: { line in print(line) },
        progress: nil,
        isCancelled: { false },
        isForceRequested: { false }
    )

    if !result.succeeded {
        fputs("Installation failed: \(result.summary)\n", stderr)
        return result.cancelled ? 2 : 1
    }
    return 0
}

let args = Array(CommandLine.arguments.dropFirst())
let opts = CliOptions.parse(args)

if opts.showHelp || opts.checkOnly || opts.quiet {
    exit(runCli(opts))
}

let app = NSApplication.shared
app.setActivationPolicy(.regular)
let controller = InstallerWindowController(options: opts)
app.delegate = controller
app.run()
exit(controller.exitCode)
