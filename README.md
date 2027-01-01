# Vexil

Vexil runs Codex, Claude Code and Antigravity in a detached local helper on Windows and macOS. The IDE extension reconnects to the same workspace session after the IDE closes or crashes — and can auto-discover and securely control Vexil services running on other PCs on your network (for example, controlling and monitoring Windows Vexil agents from macOS, or vice versa). On Windows and macOS, use the tray / menu bar icon to monitor work, cancel runs, copy your pairing code, or stop an idle helper.

See [workspace helper controls and protocol](packages/extension/HELPER.md) for standalone CLI usage, lifecycle limits and integration with other IDEs.

## Download

Get the installer from the [latest release](https://github.com/Drommedhar/vexil-official/releases/latest):

- **Windows:** `VexilSetup-<version>.exe`
- **macOS:** `VexilSetup-macos-<version>.dmg`. If macOS blocks the installer, allow it once under **System Settings → Privacy & Security**.

Node.js 20 or later must be installed. The VS Code and Visual Studio extensions are also available as separate `.vsix` files. `SHA256SUMS.txt` holds the checksums of all files.

Vexil checks GitHub for new releases and shows a badge when there is one. You need no GitHub account or token. **Settings → Vexil App Auto-Updates** sets how often it checks and whether it installs updates by itself.

### Updating while agents work

Choose **Hot Update**. Vexil saves all running agents, installs the update and continues them. Subagents keep their ID, worktree, checklist and history, and finished ones stay available for follow-ups. Subagents on another PC wait up to 20 minutes for that PC to come back. The same happens after a crash: subagents that were active in the last 30 minutes continue when Vexil starts again.

## Features

### Agent replies and Claude context

Open **Settings → Display & Provider Accounts** on the helper that runs your agents.

- **Use Caveman** is on by default. Vexil asks the orchestrator and workers to use the skill where available and keep replies concise elsewhere. Turn it off to resume normal prose. Windows and macOS setup install the [bundled Caveman skill](https://github.com/JuliusBrussee/caveman/tree/f06348cbd36e16b5c142a930b87878c7868a499a/skills/caveman) and its MIT license under `~/.agents/skills/caveman` and `~/.claude/skills/caveman` if missing. Setup preserves existing skills.
- **Claude context window** defaults to Claude Code's settings. Choose a preset or enter any whole token count from 100,000 to 1,000,000. Each new Claude process, including a resumed orchestrator or worker, gets that auto-compaction window. A running process keeps its current setting. Claude reserves space for its reply and caps the window at the model limit. Above 200K, Vexil requests the extended variant for Opus and Sonnet 4.6, which [may require usage credits](https://code.claude.com/docs/en/model-config#extended-context).

### Questions and unattended work

The orchestrator can group related questions on one card. Answer all items and submit the card together. Vexil blocks a second question card while the first is open.

Turn on **Unattended** in the composer to let the model make reversible decisions and save unresolved questions for later. This also saves an open card and releases the waiting agent. Open **Saved questions** in the chat to answer the cards in order. Answers go to the orchestrator as follow-up messages. The switch applies to this conversation. Tool approvals still apply and can pause work.

### Files and progress

Click a workspace image or its label to enlarge it. Click again or press Escape to close the preview. Hover over a named file link to see its path.

Vexil picks up Codex plan updates and Claude Code `TodoWrite` checklists. Workers can report sequential progress using only a count. After 12 tool calls without a checklist update, Vexil adds one reminder to the next Vexil tool reply. It waits for a checklist update before sending another reminder.

### Orchestration

With subagents enabled, give the orchestrator the goal directly. For substantial tasks it is prompted to delegate independent work, such as a separate review or test investigation, through Vexil. It uses model descriptions, saved role hints, available quota and permissions to choose a model. When several models fit, it favors other providers and spreads parallel work across them. Simple tasks can stay with the orchestrator. To limit which providers receive tasks or use quota, adjust **Settings → Orchestrator Subagent Restrictions**.

- **Multi-Provider Subagents with Full Model & Thinking Effort Control**:
  - **Hybrid Orchestration**: Chat with an Orchestrator (on your chosen provider, model, and effort) that, on Codex and Claude Code, automatically receives a session-scoped local `vexil` MCP server (`list_available_models`, `spawn_subagent`, `wait_for_subagents`, `update_subagent`, `broadcast_update`, `cancel_subagent`, `ask_user`, `list_subagent_questions`, `answer_subagent_question`, `memory_*`), OR click **+ Spawn** to launch parallel subagents / presets directly from the UI.
  - **Git Worktree Isolation**: Write-capable parallel subagents default to isolated Git worktrees (`.vexil/worktrees/<runId>`) with inline **View Diff** and **Apply to Workspace** controls.
- **Usage-Cap Recovery (Auto-Fallback or Wait for Reset)**:
  - Configure in **Settings** whether hitting a provider/model usage cap should automatically continue on another available provider/model (with optional custom priority order) or pause and resume once usage resets.
- **Live Mid-Run Subagent Updates (All Providers & Models)**:
  - Forward new information into actively running subagents on any provider/model via **Steer** (native Codex `turn/steer` / Claude `stream-json` stdin injection / Antigravity `stream-json`), **Interrupt & Update** (graceful interrupt + session resume with optional model/effort switch), or **Queue Next** — plus one-click **Broadcast Update** to all running subagents.
- **Live 5h & Weekly Usage + Auto-Detected Split Buckets + Availability HUD**:
  - Always visible directly inside Vexil and the VS Code bottom status bar with hover popovers for per-bucket breakdown and reset countdowns.
  - For Codex, Claude Code and Antigravity accounts in use, the popover also lists publicly reported resets: announced and forced ones, and banked ones you can still redeem. The data comes from [ResetChatGPT](https://resetchatgpt.com), which Vexil asks at most every ten minutes. It does not show whether your own account still has a banked reset.
- **Combined Cross-Provider Shared Memory Folder**:
  - Single human-readable Markdown folder (`.vexil/memory/` + optional global `~/.vexil/memory/`) shared across Codex, Claude Code, and Antigravity with automatic `<shared_memory>` briefing injection, file-locked atomic MCP writes, auto-maintained `INDEX.md`, and an in-harness **Memory** tab.
- **Cross-PC LAN Auto-Discovery & Remote Agent Control (macOS ↔ Windows)**:
  - Automatically discovers Vexil services on your local network via UDP multicast/broadcast (plus manual IP/hostname support for VPN/Tailscale).
  - Pair once with an 8-character pairing code (X25519 key exchange + AES-256-GCM encrypted transport).
  - Control and monitor remote workspaces, chat, steer subagents, approve actions, paste screenshots, search remote `@` workspace files, and view diffs/memory from another machine — while all agents continue running directly on the host PC without needing local workspace files.
- **Subagents on Other PCs, in Your Project Folder**:
  - The orchestrator can start subagents on every paired PC (`targetHost`). Only the orchestrator starts subagents. Local and remote subagents message each other directly.
  - Vexil shares the project folder with the other PC while a subagent runs there and mounts it automatically, without admin rights. Edits land directly on your PC. Turn this off per PC in **Settings → Multi-PC Parallel Worker Cluster**. Works on macOS and on Windows 11 24H2 or later; other PCs use their own copy of the project.
  - If a subagent needs files from outside the project, the orchestrator can share those folders too, read-only by default, even while the subagent runs. The subagent view lists them.
  - Remote subagents do not use your local subagent slots. They count towards the limit of the PC they run on: the lower of that PC's own **Max concurrent subagents** and the **Max** you set for it.

## Run a Hugging Face model on Google Colab

Use the [Google Colab CLI](https://github.com/googlecolab/google-colab-cli) on the machine running the Vexil helper. On Windows, run the commands in your default WSL Linux distribution. On macOS, use Terminal. Install [uv](https://docs.astral.sh/uv/) first if needed.

```sh
uv tool install google-colab-cli
colab new -s vexil --gpu T4
colab install -s vexil "transformers>=4.51,<5" accelerate
```

Complete Google's sign-in prompt. You can also use an existing named CLI session with a CUDA GPU and the same packages. [Colab GPU availability and limits](https://research.google.com/colaboratory/faq.html) vary. The runtime can consume compute units until you stop it.

1. Open **Settings → Google Colab**, enter the session name and select **Connect**. Vexil displays the GPU, available memory and Qwen3 suggestions.
2. Paste a model page URL such as [Qwen/Qwen3-4B-Instruct-2507](https://huggingface.co/Qwen/Qwen3-4B-Instruct-2507) or enter `owner/model`. Select **Check fit**. Colab reads the [Hugging Face metadata](https://huggingface.co/docs/huggingface_hub/en/package_reference/hf_api), configuration and tokenizer. The estimate includes FP16 weights, key/value cache for up to 16,384 tokens and 2.5 GiB of working space. Actual memory use can vary.
3. Select a model in the card or the regular chat picker. The first run downloads weights to Colab. Switching models replaces the previous model on the GPU. Checks and connections last for this workspace helper session.
4. When finished, **Disconnect** in Vexil and run `colab stop -s vexil` to release the VM. Cancelling a chat stops Vexil waiting for the result. A running kernel cell may finish on the VM.

Use a public, ungated, unquantized Transformers causal language model with safetensors weights and a chat template. Vexil disables custom repository code. Models have up to 2,048 output tokens per turn and return text once each generation completes. Tool calling depends on the model. Workspace tools run on the helper under the selected permissions. Prompts, text attachments, memory briefings and tool results are sent to Colab and may appear in CLI history. Connected models can also receive fallback requests and delegated tasks subject to your settings.

## Multiple Claude and Codex accounts

In **Settings → Connected Subscriptions**, choose **+ Add account** under Claude Code or Codex. Enter a short profile name, select **Add**, then **Sign in**. Complete the login in the terminal on the helper machine and select **Refresh**. Each profile shows its own quota windows. **Remove** stops routing new work to that profile and preserves its login files. Changes apply across the helper's workspaces on refresh once the provider is idle.

The orchestrator receives independent profile limits and availability in its briefing. Its `list_available_models` tool reports each profile's supported and available models, remaining quota, reset times and which models would route to that profile next.

### Optional manual setup

On the machine running the helper, save the following as `~/.vexil/accounts.json`. The file applies to all workspaces on that machine. Include only accounts that may receive those workspaces' prompts, attachments and handoffs.

```json
{
  "codex": ["default", "work"],
  "claude": ["default", "work"]
}
```

`default` uses the usual CLI login. Each additional name selects a separate directory. Use unique lowercase names containing letters, digits, hyphens or underscores, starting with a letter or digit. Omit a provider to keep its normal login. Keep credentials out of this file.

Sign in once per additional profile. In a fresh PowerShell terminal, run the commands for the providers you use, then close the terminal.

```powershell
$env:CODEX_HOME = "$HOME/.vexil/accounts/codex/work"
New-Item -ItemType Directory -Force -Path $env:CODEX_HOME
codex login

$env:CLAUDE_CONFIG_DIR = "$HOME/.vexil/accounts/claude/work"
New-Item -ItemType Directory -Force -Path $env:CLAUDE_CONFIG_DIR
claude auth login
```

On macOS, use the equivalent shell commands.

```sh
mkdir -p "$HOME/.vexil/accounts/codex/work" "$HOME/.vexil/accounts/claude/work"
CODEX_HOME="$HOME/.vexil/accounts/codex/work" codex login
CLAUDE_CONFIG_DIR="$HOME/.vexil/accounts/claude/work" claude auth login
```

Refresh the provider after changing the file. Check **Settings → Connected Subscriptions** to verify the accounts. New conversations and subagents rotate across available profiles that support the model. Saved sessions use their original profile, so keep its name and directory stable. Removing a name disables it without deleting its files.

With automatic usage-cap fallback enabled, Vexil tries another eligible profile on the same model before the configured model fallback order. This starts a new session with the request and recent output. The original CLI history stays in the original profile. Wait and fail policies still apply when selected.

## Writing messages

The message and manual dispatch fields expand as you type. They style Markdown while keeping the source editable. Type `- ` to start bullets, `1. ` for a numbered list or `> ` for a quote. Use **Shift+Enter** to continue the block and repeat on an empty list item to end it. **Tab** and **Shift+Tab** indent and outdent the current line or selected lines. Press **Escape** then **Tab** to move focus out of the editor.

In chat, **Enter** sends or queues a message. **Ctrl+Enter** (or **Cmd+Enter** on macOS) steers an active run. When file suggestions are open, **Enter** or **Tab** attaches the highlighted file.

## Development & Installation

The Windows build compiles the tray program with the 64-bit .NET Framework C# compiler. The macOS build compiles the native AppKit menu bar tray (`VexilTray`) with `swiftc`. The standalone helper files are built into `packages/extension/dist` alongside the extension bundle.

```bash
pnpm install
pnpm build
pnpm test
```

- **Run in Extension Development Host**: Open the repository folder in VS Code and press `F5`.
- **Build macOS Installer (`VexilSetup.app` / `.dmg` / `.zip`)**: Run `pnpm run build:installer:mac` on macOS (requires Xcode Command Line Tools / `swiftc` and Node.js 20+).
- **Deploy Locally on macOS**: Run `pnpm run deploy:mac` on macOS.

### Release a new version

The [Release workflow](.github/workflows/release.yml) builds and tests on Windows and macOS. If everything passes, it raises the version number, commits and tags it on `main`, and publishes all files in one release. Start it on GitHub under **Actions → Release → Run workflow**, or from a terminal, which also works for an agent:

```bash
gh workflow run release.yml -f version=patch -F notes=@notes.md
gh run watch "$(gh run list --workflow release.yml --limit 1 --json databaseId --jq '.[0].databaseId')" --exit-status
```

- `version`: `patch` (default), `minor`, `major` or a number such as `0.2.0`.
- `notes`: release notes in Markdown. Without them, GitHub lists the changes.
- `dry_run=true`: builds and tests, and keeps the files with the workflow run instead of publishing them.
- `prerelease=true`: the in-app updater ignores this release.

Only people with write access to the repository can start it. It uses the token GitHub gives each run, so no personal access token is needed.

Mac builds are signed with a Developer ID certificate. This needs the first two of these repository secrets. With the other three, Apple also notarizes the build, so macOS opens it without asking. The names are the same as in Novalist.

| Secret | Content |
| --- | --- |
| `MAC_CSC_LINK` | Developer ID Application certificate with its private key (`.p12`), base64-encoded |
| `MAC_CSC_KEY_PASSWORD` | Password of the `.p12` file |
| `APPLE_API_KEY_BASE64` | App Store Connect API key (`.p8`), base64-encoded |
| `APPLE_API_KEY_ID` | ID of that key |
| `APPLE_API_ISSUER` | Issuer ID of the App Store Connect API |

To build and upload a release from your own machine instead, set the version with `pnpm version:set 0.2.0`, commit it, then run `pnpm release:gh` on Windows and `pnpm release:gh:mac` on macOS.

### Install or update on Windows

Run `pnpm run deploy` from the repository root with PowerShell 7.3+, Node.js 20+, pnpm and the VS Code `code` command on PATH. The script installs locked dependencies, builds, typechecks and tests the project, then creates the VSIX and standalone helper ZIP in `dist/`. It uses the manifest version or increments the installed patch version when needed.

Deployment checks for busy workspaces, installs and verifies the VS Code bundle, then restarts previously running workspaces using the installed helper. All IDE windows using the same private storage directory share one service and one tray icon. See [helper controls](packages/extension/HELPER.md).

The color logo lives in `packages/extension/media/vexil.svg`. After changing its paths, run `./scripts/build-vexil-icons.ps1` on Windows to regenerate the PNG and Windows icons before building. The Activity Bar uses the monochrome silhouette in `media/icon.svg`.

## License

[MIT](LICENSE)
