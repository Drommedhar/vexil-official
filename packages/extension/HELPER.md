# Vexil workspace helper

Vexil runs one detached Node.js process per private storage directory. IDE windows share the service. Each workspace has its own authenticated endpoint, conversation state, queues and approvals. It owns provider CLIs, the MCP bridge, orchestration, queues, pending approvals, quota recovery, memory and worktrees. VS Code connects at startup. Closing a panel or quitting the IDE disconnects the UI and leaves work running, including any authorized file changes. Reopen the same workspace and Vexil chat to see current progress.

## Windows & macOS tray controls

Right-click the Vexil Windows notification area icon or click the macOS menu bar icon. Choose the workspace submenu for the project you want to control. The menu shows active runs, pending requests and queued messages. You can cancel individual runs, clear the queue, copy the LAN pairing code, or stop that workspace once idle. A gold dot on the V means input is pending. Open chat to review and answer requests. Set `vexil.showTrayIcon` to false before the next helper launch to hide the icon.

The tray belongs to the helper. Idle workspaces close after roughly ten minutes without connected clients (local or remote). The service exits when its last workspace closes unless started in `--daemon` mode (`node vexil.js daemon`). Active runs, quota waits, pending requests and queued messages keep it alive. After an explicit stop, click the Vexil status bar item or run **Vexil: Start Helper** in the Command Palette. You can also launch `VexilTray.exe` (Windows) or `~/Applications/Vexil.app` / `VexilTray` (macOS) and choose the workspace folder, or pass `--daemon` to run the background service ready for LAN discovery. This requires Node.js 20+ on PATH (or Homebrew on macOS). VS Code checks every five seconds for an externally restarted helper. Sign-out, reboot, a helper crash or killing the process can interrupt runs. Saved conversations survive on disk. Live provider processes and unsaved session state require the helper to stay alive.

## Command line

Use Node.js 20 or newer. From the directory containing the bundled files, run the following commands with the same workspace path.

```bash
node ./vexil.js start /path/to/workspace
node ./vexil.js status /path/to/workspace
node ./vexil.js stop /path/to/workspace
node ./vexil.js daemon            # Run persistent background service (LAN discoverable even with 0 workspaces)
node ./vexil.js discover          # Discover Vexil services on the local network
node ./vexil.js pair              # Show this machine's LAN pairing code and IP addresses
node ./vexil.js network regen     # Regenerate the LAN pairing code
```

All commands default to the current directory and accept a second path for private storage. The default matches the standard VS Code profile, for example `%APPDATA%\Code\User\globalStorage\vexil.vexil-harness` on Windows. Use the actual extension global storage path for other profiles. Keep this directory private to your OS account and outside the repository. The helper uses a local filesystem with hard links for atomic key creation.

Starting an existing helper returns its status. A standalone restart reuses the saved launch settings, including tray visibility. The first standalone start uses provider CLIs on PATH, default policies and presets, and the workspace's `.vexil/memory` folder. Starting from VS Code uses its settings and saved preferences. The first launch determines configuration until restart. Standalone control works without installing the extension. The chat interface currently requires VS Code.

## Connecting another IDE

Use the same private storage directory to share the service and the same workspace root to share a session. The reference clients are `packages/extension/src/connection.ts` and `helperClient.ts`. Use `node vexil.js start <workspace> <storage>` to attach a workspace or start the service. For custom launch settings use `launcher.ts`, which saves the options and registers the workspace with the service. Keep the companion scripts beside it.

1. Compute lowercase hexadecimal SHA-256 over the UTF-8 absolute workspace path, lowercased on Windows. Read the 64-character ASCII key from `helpers/<hash>/key` inside storage. Never send or log this key. The adjacent `helper.log` records startup errors.
2. Connect to IPv4 loopback on port `20000 + (hexToInt(key[0..8)) % 26000)`, using the first eight hex digits. Frames are UTF-8 JSON followed by LF. The server sends a random hex challenge.
3. Generate a 32-byte random nonce encoded as lowercase hex. Reply with fields `nonce` and `proof`. The proof is lowercase hex HMAC-SHA256 using the ASCII key over the UTF-8 concatenation of `vexil/1/client/`, challenge and nonce. Verify the server's proof using `vexil/1/server/` instead before sending commands. Disconnect on mismatch.
4. Send `{"type":"subscribe","enabled":true}` for a current snapshot and live events. Disable the subscription while hidden to receive only status and preferences. Reconnect and resubscribe after connection loss. Avoid replaying actions whose outcome is unknown.
5. Use the schemas in `packages/shared/src/protocol.ts` for chat, approvals, cancellation and other session actions. File dialogs, editor operations, login terminals and attachment preparation belong in the client. Diff replies go to the requester. All clients share the active conversation. Additional events are defined in `transport.ts` and `connection.ts`.
6. Send `{"type":"health"}` to inspect work or `{"type":"shutdown"}` to stop. A busy helper returns health and continues running. A successful shutdown broadcasts `{"type":"stopping"}`. Suppress automatic restart until the user requests it.

## Cross-PC LAN Auto-Discovery & Remote Protocol

When `vexil.network.enabled` is true (default), the service binds a multiplexed remote gateway on TCP port `47420` (configurable via `vexil.network.port`, falling back to an available port if busy) and announces its presence via UDP multicast (`239.255.77.76:47421`) and directed subnet broadcasts.

1. Unauthenticated broadcasts and TCP probes expose only public metadata (`hostId`, `hostname`, `platform`, `version`, `port`, and workspace folder names/counts — never full paths, secrets, or chat contents).
2. First-time pairing uses an ephemeral X25519 key exchange plus an HMAC-SHA256 proof of the host's 8-character pairing code (rate-limited per IP). The host issues a dedicated 256-bit `clientKey` encrypted with the ECDH-derived AES-256-GCM key and stores the client record in `<storageDir>/network/clients.json` (mode `0600`).
3. Authenticated connections perform HMAC-SHA256 mutual challenge-response (`vexil/2/client/` and `vexil/2/server/`) and upgrade all subsequent frames to directional AES-256-GCM encryption derived via HKDF-SHA256.
4. All agent processes, MCP tools, git worktrees, `@` workspace file searches, pasted image uploads, and shared memory operations execute on the remote host machine — the connecting IDE does not need local access to the remote workspace.

### Subagents on other PCs

The coordinator opens one connection per remote subagent and, unless sharing is off for that PC, a second one to the same gateway port for the shared folder.

- **Limits:** a remote subagent never uses a local slot. The worker PC reports its limit and enforces it when a subagent starts. The limit is the highest **Max concurrent subagents** among its open workspaces, or the most recently saved one if none is open. Its own subagents count too.
- **Shared folder:** the worker's helper hands the second connection to a separate process (`helper.js --share-server`), which mounts the coordinator's project folder below `<storageDir>/shares` on macOS (loopback NFS) or on a free drive letter on Windows 11 24H2 or later (loopback SMB with a random password). On Windows one such process serves all mounts, because Windows connects a server name to one port and one user only. Neither needs admin rights. No additional port is opened on the network, and all file traffic uses the encrypted connection. The folder is unmounted when the subagent finishes or either side disconnects, and mounted again if the subagent gets a follow-up.
- **Access:** the share covers the workspace's git repository, or the workspace folder outside git. This includes ignored files such as `.env`. Paths and links that leave it are refused. Read-only subagents get a read-only mount. Worktree subagents can write only to their worktree and git data. Git hooks and git configuration can never be changed remotely.
- **Fallback:** if mounting fails, the subagent uses the worker's own copy of the same project (same git remote or folder name, or the configured path) and says so. Without such a copy, or if the orchestrator asked for folders outside the project, the start fails.
- **Folders outside the project:** the orchestrator can share more folders with `sharedFolders` in `spawn_subagent`, or in `update_subagent` while the subagent runs. They appear next to the project in the same mount. Each is read-only unless requested as read-write. Read-only subagents never get write access, and folders that overlap the project can only be shared read-only. The home folder as a whole, and anything above it, is refused. There is no extra prompt to the user; the subagent view lists the folders. If sharing is off for a PC, these requests are refused too.
- **File sizes:** there is no size limit. The mounts use 64-bit sizes, and attachments and patches above 4 MB are sent in 1 MB steps.
- **Peers and memory:** peer messages, and memory tools in a shared folder, are answered by the coordinator, so all its subagents see each other wherever they run.

Older Windows versions and Linux workers cannot mount folders and use the fallback.
