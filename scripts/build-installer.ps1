#requires -Version 7.3
[CmdletBinding()]
param(
    [string]$Version,
    [ValidateSet('Release', 'Debug')]
    [string]$Configuration = 'Release',
    [switch]$SkipNodeBuild
)

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true

$root = Split-Path $PSScriptRoot
$extension = Join-Path $root 'packages/extension'
$bundle = Join-Path $extension 'dist'
$vsManifest = Join-Path $root 'packages/vs-extension/source.extension.vsixmanifest'
$installerProj = Join-Path $root 'packages/installer/Vexil.Installer.csproj'
$outDir = Join-Path $root 'dist'

function Find-MsBuild {
    $vswhere = "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe"
    if (Test-Path $vswhere) {
        $candidates = @(
            & $vswhere -all -prerelease -products * -find 'MSBuild\**\Bin\amd64\MSBuild.exe'
            & $vswhere -all -prerelease -products * -find 'MSBuild\**\Bin\MSBuild.exe'
        ) | Where-Object { $_ -and (Test-Path $_) }
        foreach ($preferred in @('Professional', 'Enterprise', 'Community', 'BuildTools')) {
            $match = $candidates | Where-Object { $_ -like "*\$preferred\*" } | Select-Object -First 1
            if ($match) { return $match }
        }
        if ($candidates.Count -gt 0) { return $candidates[0] }
    }
    foreach ($year in @('18', '2026', '2022')) {
        foreach ($edition in @('Professional', 'Enterprise', 'Community', 'BuildTools')) {
            $direct = "C:\Program Files\Microsoft Visual Studio\$year\$edition\MSBuild\Current\Bin\amd64\MSBuild.exe"
            if (Test-Path $direct) { return $direct }
        }
    }
    throw 'MSBuild for Visual Studio was not found.'
}

Push-Location $root
try {
    if (-not $SkipNodeBuild) {
        pnpm build
    }

    if (-not $Version) {
        [xml]$manifestXml = Get-Content -Raw -LiteralPath $vsManifest
        $ns = New-Object System.Xml.XmlNamespaceManager($manifestXml.NameTable)
        $ns.AddNamespace('v', 'http://schemas.microsoft.com/developer/vsx-schema/2011')
        $Version = $manifestXml.SelectSingleNode('//v:Identity', $ns).GetAttribute('Version')
    }

    New-Item -ItemType Directory -Force -Path $outDir | Out-Null

    # 1. Package VS Code VSIX & standalone desktop app + helper zip if missing or rebuilding
    $vscodeVsix = Join-Path $outDir "vexil-harness-$Version.vsix"
    $helperZip = Join-Path $outDir "vexil-helper-win-$Version.zip"
    $desktopDist = Join-Path $root 'packages/desktop/dist'
    if (-not $SkipNodeBuild -or -not (Test-Path $vscodeVsix) -or -not (Test-Path $helperZip)) {
        Push-Location $extension
        try {
            node node_modules/@vscode/vsce/vsce package $Version --no-update-package-json --no-dependencies --allow-missing-repository --skip-license --out $vscodeVsix | Out-Host
            $stageDir = Join-Path ([IO.Path]::GetTempPath()) ("vexil-stage-" + [Guid]::NewGuid().ToString('N'))
            New-Item -ItemType Directory -Force -Path $stageDir | Out-Null
            try {
                if (Test-Path $desktopDist) {
                    Copy-Item -Path (Join-Path $desktopDist '*') -Destination $stageDir -Recurse -Force
                    Get-ChildItem -Path $stageDir -Include *.xml,*.pdb,*.map -File -Recurse | Remove-Item -Force -ErrorAction SilentlyContinue
                } else {
                    foreach ($f in @('helper.js','vexil.js','VexilTray.exe','mcp-server.js','claude-statusline.js')) {
                        Copy-Item -LiteralPath (Join-Path $bundle $f) -Destination $stageDir -Force
                    }
                }
                Copy-Item -LiteralPath (Join-Path $extension 'HELPER.md') -Destination $stageDir -Force
                if (Test-Path $helperZip) { Remove-Item -LiteralPath $helperZip -Force }
                Add-Type -AssemblyName System.IO.Compression.FileSystem
                [System.IO.Compression.ZipFile]::CreateFromDirectory($stageDir, $helperZip, [System.IO.Compression.CompressionLevel]::Optimal, $false)
            } finally {
                Remove-Item -LiteralPath $stageDir -Recurse -Force -ErrorAction SilentlyContinue
            }
        } finally {
            Pop-Location
        }
    }

    # 2. Build VS 2026 (new SDK) & VS 2022 VSIXs if missing or rebuilding
    $vs2026Vsix = Join-Path $outDir "Vexil.VisualStudio.2026-$Version.vsix"
    $vs2022Vsix = Join-Path $outDir "Vexil.VisualStudio.2022-$Version.vsix"
    if (-not $SkipNodeBuild -or -not (Test-Path $vs2026Vsix) -or -not (Test-Path $vs2022Vsix)) {
        & (Join-Path $PSScriptRoot 'build-vs.ps1') -Configuration $Configuration -SkipNodeBuild
    }

    foreach ($required in @($helperZip, $vscodeVsix, $vs2026Vsix, $vs2022Vsix)) {
        if (-not (Test-Path $required)) {
            throw "Required payload artifact missing: $required"
        }
    }

    # 3. Compile single-file VexilSetup executable with all 4 payloads embedded
    $msbuild = Find-MsBuild
    Write-Host "Building single-file VexilSetup-$Version.exe with MSBuild: $msbuild"
    & $msbuild $installerProj /t:Rebuild `
        /p:Configuration=$Configuration `
        /p:PayloadVersion=$Version `
        /p:HelperZipPath=$helperZip `
        /p:VsCodeVsixPath=$vscodeVsix `
        /p:Vs2026VsixPath=$vs2026Vsix `
        /p:Vs2022VsixPath=$vs2022Vsix `
        /nologo /v:minimal

    $builtExe = Join-Path $root "packages/installer/bin/$Configuration/VexilSetup.exe"
    if (-not (Test-Path $builtExe)) {
        throw "Expected installer executable not found at $builtExe"
    }

    $targetExe = Join-Path $outDir "VexilSetup-$Version.exe"
    Copy-Item -LiteralPath $builtExe -Destination $targetExe -Force
    $sizeMb = [Math]::Round((Get-Item $targetExe).Length / 1MB, 2)
    Write-Host "Built bundled installer: $targetExe ($sizeMb MB)"
} finally {
    Pop-Location
}
