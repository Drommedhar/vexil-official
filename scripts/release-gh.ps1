#requires -Version 7.3
[CmdletBinding()]
param(
    [string]$Version,
    [switch]$SkipBuild,
    [switch]$SkipTests,
    [switch]$Draft,
    [switch]$Prerelease,
    [string]$Notes,
    [string]$Repo = 'Drommedhar/vexil-official'
)

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true

$root = Split-Path $PSScriptRoot
$vsManifest = Join-Path $root 'packages/vs-extension/source.extension.vsixmanifest'
$outDir = Join-Path $root 'dist'

if (-not (Get-Command gh -ErrorAction SilentlyContinue)) {
    throw 'GitHub CLI (gh) was not found on PATH. Install it from https://cli.github.com/ and run `gh auth login`.'
}

Push-Location $root
try {
    if (-not $Version) {
        [xml]$manifestXml = Get-Content -Raw -LiteralPath $vsManifest
        $ns = New-Object System.Xml.XmlNamespaceManager($manifestXml.NameTable)
        $ns.AddNamespace('vsx', 'http://schemas.microsoft.com/developer/vsx-schema/2011')
        $identity = $manifestXml.SelectSingleNode('//vsx:Identity', $ns)
        $Version = $identity.Attributes['Version'].Value
    }

    $tag = if ($Version.StartsWith('v')) { $Version } else { "v$Version" }
    $cleanVersion = $Version.TrimStart('v')

    if (-not $SkipBuild) {
        Write-Host "Building Vexil $cleanVersion locally..." -ForegroundColor Cyan
        pnpm build
        pnpm typecheck
        if (-not $SkipTests) {
            pnpm test -- --maxWorkers=2
        }
        # build-installer.ps1 -SkipNodeBuild reuses existing packages, so drop any from an earlier build.
        @(
            "VexilSetup-$cleanVersion.exe",
            "vexil-harness-$cleanVersion.vsix",
            "vexil-helper-win-$cleanVersion.zip",
            "Vexil.VisualStudio.2026-$cleanVersion.vsix",
            "Vexil.VisualStudio.2022-$cleanVersion.vsix"
        ) | ForEach-Object { Join-Path $outDir $_ } |
            Where-Object { Test-Path -LiteralPath $_ } |
            Remove-Item -Force
        & (Join-Path $PSScriptRoot 'build-installer.ps1') -Version $cleanVersion -SkipNodeBuild
    }

    $artifacts = @(
        (Join-Path $outDir "VexilSetup-$cleanVersion.exe"),
        (Join-Path $outDir "vexil-harness-$cleanVersion.vsix"),
        (Join-Path $outDir "Vexil.VisualStudio.2026-$cleanVersion.vsix"),
        (Join-Path $outDir "Vexil.VisualStudio.2022-$cleanVersion.vsix")
    )

    foreach ($artifact in $artifacts) {
        if (-not (Test-Path -LiteralPath $artifact)) {
            throw "Expected release artifact not found: $artifact"
        }
    }

    $existing = $null
    try {
        $existing = gh release view $tag --repo $Repo --json url 2>$null
    } catch {
        $existing = $null
    }

    if ($existing) {
        Write-Host "Release $tag already exists on $Repo — uploading/replacing artifacts..." -ForegroundColor Yellow
        gh release upload $tag @artifacts --repo $Repo --clobber
    } else {
        Write-Host "Creating GitHub Release $tag on $Repo from local build..." -ForegroundColor Cyan
        $args = @('release', 'create', $tag) + $artifacts + @(
            '--repo', $Repo,
            '--title', "Vexil $tag"
        )
        if ($Notes) {
            $args += @('--notes', $Notes)
        } else {
            $args += '--generate-notes'
        }
        if ($Draft) { $args += '--draft' }
        if ($Prerelease) { $args += '--prerelease' }
        & gh @args
    }

    Write-Host "Published Vexil $tag to https://github.com/$Repo/releases/tag/$tag" -ForegroundColor Green
} finally {
    Pop-Location
}
