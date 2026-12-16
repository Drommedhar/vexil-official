#requires -Version 7.3
[CmdletBinding()]
param([string]$Storage = "$env:APPDATA\Code\User\globalStorage\vexil.vexil-harness")

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$root = Split-Path $PSScriptRoot
$extension = Join-Path $root 'packages/extension'
$bundle = Join-Path $extension 'dist'
$cli = Join-Path $bundle 'vexil.js'
$id = 'vexil.vexil-harness'

function Get-VexilSessions {
    if (!(Test-Path "$Storage/helpers")) { return }
    foreach ($file in Get-ChildItem "$Storage/helpers/*/options.json") {
        $config = Get-Content -Raw -LiteralPath $file.FullName | ConvertFrom-Json
        $PSNativeCommandUseErrorActionPreference = $false
        $result = node $cli status $config.workspaceRoot $Storage 2>&1
        if ($LASTEXITCODE -ne 0) {
            if ("$result" -like 'No helper running for *') { continue }
            throw "$result"
        }
        $health = $result | ConvertFrom-Json
        if (!$health.pid) { throw "Missing health response for $($config.workspaceRoot)" }
        if ($health.busy) { throw "Finish pending work in $($health.workspace) before updating." }
        $health | Add-Member -NotePropertyName TrayEnabled -NotePropertyValue $config.tray -PassThru
    }
}

function New-VexilPackage([string]$Version) {
    $out = Join-Path $root 'dist'
    New-Item -ItemType Directory -Force -Path $out | Out-Null
    $package = Join-Path $out "vexil-harness-$Version.vsix"
    Push-Location $extension
    try {
        node node_modules/@vscode/vsce/vsce package $Version --no-update-package-json --no-dependencies --allow-missing-repository --skip-license --out $package | Out-Host
        $files = 'helper.js','vexil.js','VexilTray.exe','mcp-server.js','claude-statusline.js' | ForEach-Object { Join-Path $bundle $_ }
        Compress-Archive -LiteralPath ($files + "$extension/HELPER.md") -DestinationPath "$out/vexil-helper-win-$Version.zip" -Force
    } finally { Pop-Location }
    return $package
}

function Install-VexilBundle([string]$Package, [string]$Version) {
    code --install-extension $Package --force | Out-Host
    $installed = code --locate-extension $id
    if (!$installed -or (Get-Content "$installed/package.json" -Raw | ConvertFrom-Json).version -ne $Version) {
        throw "VS Code did not select Vexil $Version"
    }
    foreach ($file in Get-ChildItem $bundle -File -Recurse -Include *.js,*.exe,*.html,*.css) {
        $relative = [IO.Path]::GetRelativePath($bundle, $file.FullName)
        if ((Get-FileHash $file.FullName).Hash -ne (Get-FileHash "$installed/dist/$relative").Hash) {
            throw "Installed file mismatch for $relative"
        }
    }
    return "$installed/dist/vexil.js"
}

function Assert-VexilProcesses([int]$ServiceId, [string]$InstalledCli, [bool]$TrayEnabled) {
    $directory = Split-Path $InstalledCli
    $service = Get-CimInstance Win32_Process -Filter "ProcessId=$ServiceId"
    $expected = Join-Path $directory 'helper.js'
    if (!$service -or !$service.CommandLine.Contains($expected, [StringComparison]::OrdinalIgnoreCase)) {
        throw "Helper $ServiceId is not running from $directory"
    }
    $trayPath = Join-Path $directory 'VexilTray.exe'
    for ($attempt = 0; $attempt -lt 20; $attempt++) {
        $trays = @(Get-CimInstance Win32_Process -Filter "Name='VexilTray.exe' AND ParentProcessId=$ServiceId")
        if ($trays.Count -eq [int]$TrayEnabled -and (!$TrayEnabled -or $trays[0].ExecutablePath -eq $trayPath)) {
            Write-Host "Verified service $ServiceId with $($trays.Count) managed tray process(es)"
            return
        }
        Start-Sleep -Milliseconds 250
    }
    throw "Unexpected tray process count or executable path for helper $ServiceId"
}

function Restart-VexilSessions($Sessions, [string]$InstalledCli) {
    $stopped = @()
    try {
        foreach ($session in $Sessions) {
            node $cli stop $session.workspace $Storage
            $stopped += $session.workspace
        }
        foreach ($processId in $Sessions.pid | Sort-Object -Unique) {
            $process = Get-Process -Id $processId -ErrorAction SilentlyContinue
            if ($process -and !$process.WaitForExit(10000)) { throw "Old helper $processId still running" }
        }
    } finally {
        $started = foreach ($workspace in $stopped) {
            node $InstalledCli start $workspace $Storage | ConvertFrom-Json
        }
        $started | Format-Table workspace,pid
    }
    if ($stopped.Count -and (@($started.pid | Sort-Object -Unique).Count -ne 1 -or $started.Count -ne $stopped.Count)) {
        throw 'Expected all workspaces to share one helper'
    }
    Assert-VexilProcesses $started[0].pid $InstalledCli ($Sessions.TrayEnabled -contains $true)
}

Push-Location $root
try {
    pnpm install --frozen-lockfile
    pnpm build
    pnpm typecheck
    pnpm test
    $version = [version](Get-Content "$extension/package.json" -Raw | ConvertFrom-Json).version
    $current = code --list-extensions --show-versions | Where-Object { $_ -like "$id@*" }
    if ($current) {
        $previous = [version]($current.Split('@')[1])
        if ($previous -ge $version) { $version = [version]::new($previous.Major, $previous.Minor, $previous.Build + 1) }
    }
    $package = New-VexilPackage $version
    $sessions = @(Get-VexilSessions)
    $installedCli = Install-VexilBundle $package $version
    if ($sessions.Count) { Restart-VexilSessions $sessions $installedCli }
    Write-Host "Vexil $version installed and verified at $installedCli"
} finally { Pop-Location }
