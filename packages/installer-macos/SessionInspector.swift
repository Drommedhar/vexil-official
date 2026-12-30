import CommonCrypto
import Darwin
import Foundation

struct WorkspaceSessionInfo {
    let workspace: String
    let pid: Int
    let busy: Bool
    let pendingCount: Int
    let queuedCount: Int
    let activeAgents: [String]
    let key: String
    let port: Int

    func formatSummary() -> String {
        var parts: [String] = []
        if !activeAgents.isEmpty {
            parts.append("\(activeAgents.count) active agent(s): \(activeAgents.joined(separator: ", "))")
        }
        if pendingCount > 0 {
            parts.append("\(pendingCount) pending prompt(s)")
        }
        if queuedCount > 0 {
            parts.append("\(queuedCount) queued message(s)")
        }
        if !parts.isEmpty {
            return parts.joined(separator: " · ")
        }
        return busy ? "starting/busy" : "idle"
    }
}

struct RunningVexilProcess {
    let pid: Int32
    let name: String
    let commandLine: String
}

enum SessionInspector {
    static func defaultStorageDir() -> String {
        let home = NSHomeDirectory()
        return "\(home)/Library/Application Support/Code/User/globalStorage/vexil.vexil-harness"
    }

    static func defaultInstallDir() -> String {
        let home = NSHomeDirectory()
        return "\(home)/Library/Application Support/Vexil"
    }

    static func querySessions(storageDir: String) -> [WorkspaceSessionInfo] {
        let fm = FileManager.default
        let helpersDir = URL(fileURLWithPath: storageDir).appendingPathComponent("helpers")
        guard let entries = try? fm.contentsOfDirectory(at: helpersDir, includingPropertiesForKeys: [.isDirectoryKey]) else {
            return []
        }

        var results: [WorkspaceSessionInfo] = []
        for dir in entries {
            if let info = probeHelperDir(dir) {
                results.append(info)
            }
        }
        return results.sorted { $0.workspace.localizedCaseInsensitiveCompare($1.workspace) == .orderedAscending }
    }

    private static func probeHelperDir(_ helperDir: URL) -> WorkspaceSessionInfo? {
        let keyURL = helperDir.appendingPathComponent("key")
        guard let rawKey = try? String(contentsOf: keyURL, encoding: .utf8) else { return nil }
        let key = rawKey.trimmingCharacters(in: .whitespacesAndNewlines)
        guard isHex64(key) else { return nil }

        var fallbackWorkspace: String?
        let optionsURL = helperDir.appendingPathComponent("options.json")
        if let optData = try? Data(contentsOf: optionsURL),
           let optObj = try? JSONSerialization.jsonObject(with: optData) as? [String: Any],
           let ws = optObj["workspaceRoot"] as? String {
            fallbackWorkspace = ws
        }

        let port = computePort(key: key)
        guard let health = sendCommand(port: port, key: key, commandType: "health", timeoutSec: 2.5) else {
            return nil
        }

        let workspace = (health["workspace"] as? String) ?? fallbackWorkspace ?? helperDir.path
        let pid = (health["pid"] as? Int) ?? Int((health["pid"] as? Double) ?? 0)
        let busy = (health["busy"] as? Bool) ?? false
        let pending = (health["pending"] as? Int) ?? 0
        let queued = (health["queued"] as? Int) ?? 0

        var agents: [String] = []
        if let arr = health["agents"] as? [[String: Any]] {
            for entry in arr {
                let role = (entry["role"] as? String) ?? "Agent"
                let status = (entry["status"] as? String) ?? ""
                agents.append(status.isEmpty ? role : "\(role) (\(status))")
            }
        }

        return WorkspaceSessionInfo(
            workspace: workspace,
            pid: pid,
            busy: busy,
            pendingCount: pending,
            queuedCount: queued,
            activeAgents: agents,
            key: key,
            port: port
        )
    }

    @discardableResult
    static func requestGracefulShutdown(_ session: WorkspaceSessionInfo) -> Bool {
        guard let resp = sendCommand(port: session.port, key: session.key, commandType: "shutdown", timeoutSec: 4.0) else {
            return true
        }
        return (resp["type"] as? String) == "stopping"
    }

    /// Saves the running agents and stops the helper. The updated helper continues them.
    /// Returns an error message, or nil on success.
    static func requestHandoff(_ session: WorkspaceSessionInfo) -> String? {
        guard let resp = sendCommand(port: session.port, key: session.key, commandType: "prepare_handoff", timeoutSec: 60) else {
            return "The helper did not answer."
        }
        if (resp["type"] as? String) == "handoff_ready" { return nil }
        return (resp["error"] as? String) ?? "Unexpected answer from the helper."
    }

    static func findRunningVexilProcesses() -> [RunningVexilProcess] {
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: "/bin/ps")
        proc.arguments = ["-eo", "pid=,comm=,args="]
        let pipe = Pipe()
        proc.standardOutput = pipe
        proc.standardError = Pipe()
        do {
            try proc.run()
            let data = pipe.fileHandleForReading.readDataToEndOfFile()
            proc.waitUntilExit()
            guard let output = String(data: data, encoding: .utf8) else { return [] }
            let myPid = getpid()
            var found: [RunningVexilProcess] = []
            for rawLine in output.split(separator: "\n") {
                let line = rawLine.trimmingCharacters(in: .whitespaces)
                if line.isEmpty { continue }
                let parts = line.split(maxSplits: 2, omittingEmptySubsequences: true, whereSeparator: { $0.isWhitespace })
                guard parts.count >= 3, let pid = Int32(parts[0]), pid != myPid else { continue }
                let comm = String(parts[1])
                let args = String(parts[2])
                let lowerArgs = args.lowercased()
                let baseName = URL(fileURLWithPath: comm).lastPathComponent
                if baseName == "VexilTray" || lowerArgs.contains("/vexiltray") {
                    found.append(RunningVexilProcess(pid: pid, name: "VexilTray", commandLine: args))
                } else if lowerArgs.contains("helper.js") &&
                          (lowerArgs.contains("vexil") || lowerArgs.contains("drommedhar")) {
                    found.append(RunningVexilProcess(pid: pid, name: "node (Vexil helper)", commandLine: args))
                }
            }
            return found
        } catch {
            return []
        }
    }

    static func waitForProcessesToExit(pids: [Int32], timeoutMs: Int) {
        let unique = Array(Set(pids.filter { $0 > 0 }))
        guard !unique.isEmpty else { return }
        let deadline = Date().addingTimeInterval(Double(timeoutMs) / 1000.0)
        while Date() < deadline {
            let alive = unique.contains { pid in
                kill(pid, 0) == 0 || errno == EPERM
            }
            if !alive { return }
            Thread.sleep(forTimeInterval: 0.2)
        }
    }

    static func forceKillVexilProcesses(log: (String) -> Void) {
        let procs = findRunningVexilProcesses()
        guard !procs.isEmpty else { return }
        for p in procs {
            log("Stopping \(p.name) (PID \(p.pid))…")
            kill(p.pid, SIGTERM)
        }
        waitForProcessesToExit(pids: procs.map { $0.pid }, timeoutMs: 2500)
        let remaining = findRunningVexilProcesses()
        for p in remaining {
            log("Force killing \(p.name) (PID \(p.pid))…")
            kill(p.pid, SIGKILL)
        }
    }

    private static func computePort(key: String) -> Int {
        let prefix = UInt32(key.prefix(8), radix: 16) ?? 0
        return 20000 + Int(prefix % 26000)
    }

    private static func isHex64(_ value: String) -> Bool {
        guard value.count == 64 else { return false }
        for scalar in value.unicodeScalars {
            let v = scalar.value
            let isDigit = v >= 48 && v <= 57
            let isLowerHex = v >= 97 && v <= 102
            if !isDigit && !isLowerHex { return false }
        }
        return true
    }

    private static func computeProof(key: String, role: String, payload: String) -> String {
        let keyData = Data(key.utf8)
        let msgData = Data("vexil/1/\(role)/\(payload)".utf8)
        var mac = [UInt8](repeating: 0, count: Int(CC_SHA256_DIGEST_LENGTH))
        keyData.withUnsafeBytes { keyPtr in
            msgData.withUnsafeBytes { msgPtr in
                CCHmac(
                    CCHmacAlgorithm(kCCHmacAlgSHA256),
                    keyPtr.baseAddress,
                    keyData.count,
                    msgPtr.baseAddress,
                    msgData.count,
                    &mac
                )
            }
        }
        return mac.map { String(format: "%02x", $0) }.joined()
    }

    private static func fixedTimeEqual(_ a: String, _ b: String) -> Bool {
        let ab = Array(a.utf8)
        let bb = Array(b.utf8)
        guard ab.count == bb.count else { return false }
        var diff: UInt8 = 0
        for i in 0..<ab.count {
            diff |= ab[i] ^ bb[i]
        }
        return diff == 0
    }

    private static func randomHex32() -> String {
        var bytes = [UInt8](repeating: 0, count: 32)
        arc4random_buf(&bytes, bytes.count)
        return bytes.map { String(format: "%02x", $0) }.joined()
    }

    private static func sendCommand(
        port: Int,
        key: String,
        commandType: String,
        timeoutSec: Double
    ) -> [String: Any]? {
        let fd = socket(AF_INET, SOCK_STREAM, 0)
        guard fd >= 0 else { return nil }
        defer { close(fd) }

        var tv = timeval(tv_sec: Int(timeoutSec), tv_usec: Int32((timeoutSec - floor(timeoutSec)) * 1_000_000))
        setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))
        setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))
        var noSigPipe: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &noSigPipe, socklen_t(MemoryLayout<Int32>.size))

        var addr = sockaddr_in()
        addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_port = in_port_t(UInt16(port).bigEndian)
        inet_pton(AF_INET, "127.0.0.1", &addr.sin_addr)

        let connRes = withUnsafePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                connect(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        guard connRes == 0 else { return nil }

        var readBuf = Data()

        guard let challengeLine = readLineFromSocket(fd, buffer: &readBuf),
              let challengeObj = parseJson(challengeLine),
              let challenge = challengeObj["challenge"] as? String,
              isHex64(challenge) else {
            return nil
        }

        let nonce = randomHex32()
        let clientProof = computeProof(key: key, role: "client", payload: challenge + nonce)
        let expectedServerProof = computeProof(key: key, role: "server", payload: challenge + nonce)

        guard writeJsonLine(fd, ["nonce": nonce, "proof": clientProof]) else { return nil }

        guard let serverLine = readLineFromSocket(fd, buffer: &readBuf),
              let serverObj = parseJson(serverLine),
              let serverProof = serverObj["proof"] as? String,
              fixedTimeEqual(serverProof, expectedServerProof) else {
            return nil
        }

        guard writeJsonLine(fd, ["type": commandType]) else { return nil }
        // The helper reports status changes while it stops agents.
        let deadline = Date().addingTimeInterval(timeoutSec)
        while Date() < deadline {
            guard let replyLine = readLineFromSocket(fd, buffer: &readBuf), let reply = parseJson(replyLine) else { return nil }
            let type = reply["type"] as? String
            if type != "status" && type != "preference" { return reply }
        }
        return nil
    }

    private static func readLineFromSocket(_ fd: Int32, buffer: inout Data) -> String? {
        var chunk = [UInt8](repeating: 0, count: 4096)
        while true {
            if let nlIndex = buffer.firstIndex(of: 0x0A) {
                let lineData = buffer.subdata(in: buffer.startIndex..<nlIndex)
                buffer.removeSubrange(buffer.startIndex...nlIndex)
                return String(data: lineData, encoding: .utf8)
            }
            let n = recv(fd, &chunk, chunk.count, 0)
            if n <= 0 { return nil }
            buffer.append(chunk, count: n)
            if buffer.count > 2 * 1024 * 1024 { return nil }
        }
    }

    private static func writeJsonLine(_ fd: Int32, _ obj: [String: Any]) -> Bool {
        guard let jsonData = try? JSONSerialization.data(withJSONObject: obj),
              var str = String(data: jsonData, encoding: .utf8) else { return false }
        str.append("\n")
        let data = Data(str.utf8)
        return data.withUnsafeBytes { ptr in
            guard let base = ptr.baseAddress else { return false }
            var total = 0
            while total < data.count {
                let written = send(fd, base.advanced(by: total), data.count - total, 0)
                if written <= 0 { return false }
                total += written
            }
            return true
        }
    }

    private static func parseJson(_ line: String) -> [String: Any]? {
        guard let data = line.data(using: .utf8) else { return nil }
        return try? JSONSerialization.jsonObject(with: data) as? [String: Any]
    }
}
