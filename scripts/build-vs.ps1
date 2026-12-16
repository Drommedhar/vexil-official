#requires -Version 7.3
[CmdletBinding()]
param(
    [ValidateSet('Release', 'Debug')]
    [string]$Configuration = 'Release',
    [switch]$SkipNodeBuild,
    [switch]$Install
)

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true

$root = Split-Path $PSScriptRoot
$vsProj = Join-Path $root 'packages/vs-extension/Vexil.VisualStudio.csproj'
$manifestPath = Join-Path $root 'packages/vs-extension/source.extension.vsixmanifest'
$outDir = Join-Path $root 'dist'

function Find-VsixInstallerForMajor {
    param([int]$Major)
    $vswhere = "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe"
    if (Test-Path $vswhere) {
        $raw = & $vswhere -all -prerelease -products * -format json
        if ($raw) {
            $instances = $raw | ConvertFrom-Json
            $matching = @($instances | Where-Object { $_.installationVersion -like "$Major.*" })
            foreach ($preferred in @('Professional', 'Enterprise', 'Community')) {
                $hit = $matching | Where-Object { $_.displayName -like "*$preferred*" } | Select-Object -First 1
                if ($hit) {
                    $p = Join-Path $hit.installationPath 'Common7\IDE\VSIXInstaller.exe'
                    if (Test-Path $p) { return $p }
                }
            }
            foreach ($inst in $matching) {
                $p = Join-Path $inst.installationPath 'Common7\IDE\VSIXInstaller.exe'
                if (Test-Path $p) { return $p }
            }
        }
    }
    $folders = if ($Major -eq 18) { @('18', '2026') } else { @('2022') }
    foreach ($folder in $folders) {
        foreach ($edition in @('Professional', 'Enterprise', 'Community')) {
            $p = "C:\Program Files\Microsoft Visual Studio\$folder\$edition\Common7\IDE\VSIXInstaller.exe"
            if (Test-Path $p) { return $p }
        }
    }
    return $null
}

Push-Location $root
try {
    if (-not $SkipNodeBuild) {
        pnpm build
    }

    Write-Host "Building Visual Studio 2026 (vs18_11) and Visual Studio 2022 (vs17_14) extensions via dotnet SDK..."
    dotnet build $vsProj -c $Configuration -p:DeployExtension=false /nologo -v:minimal

    $built2026 = Join-Path $root "packages/vs-extension/bin/$Configuration/vs18_11/Vexil.VisualStudio.vsix"
    $built2022 = Join-Path $root "packages/vs-extension/bin/$Configuration/vs17_14/Vexil.VisualStudio.vsix"
    if (-not (Test-Path $built2026)) { throw "Expected VS 2026 VSIX output not found at $built2026" }
    if (-not (Test-Path $built2022)) { throw "Expected VS 2022 VSIX output not found at $built2022" }

    [xml]$manifest = Get-Content -Raw -LiteralPath $manifestPath
    $ns = New-Object System.Xml.XmlNamespaceManager($manifest.NameTable)
    $ns.AddNamespace('v', 'http://schemas.microsoft.com/developer/vsx-schema/2011')
    $version = $manifest.SelectSingleNode('//v:Identity', $ns).GetAttribute('Version')

    New-Item -ItemType Directory -Force -Path $outDir | Out-Null
    $target2026 = Join-Path $outDir "Vexil.VisualStudio.2026-$version.vsix"
    $target2022 = Join-Path $outDir "Vexil.VisualStudio.2022-$version.vsix"
    Copy-Item -LiteralPath $built2026 -Destination $target2026 -Force
    Copy-Item -LiteralPath $built2022 -Destination $target2022 -Force

    Write-Host "Packaged Visual Studio 2026 (18.x) extension: $target2026"
    Write-Host "Packaged Visual Studio 2022 (17.14) extension: $target2022"

    if ($Install) {
        $installedAny = $false
        $inst2026 = Find-VsixInstallerForMajor -Major 18
        if ($inst2026) {
            Write-Host "Installing VS 2026 extension via $inst2026 ..."
            & $inst2026 /quiet $target2026
            $installedAny = $true
        }
        $inst2022 = Find-VsixInstallerForMajor -Major 17
        if ($inst2022) {
            Write-Host "Installing VS 2022 extension via $inst2022 ..."
            & $inst2022 /quiet $target2022
            $installedAny = $true
        }
        if (-not $installedAny) {
            Write-Warning "No Visual Studio 2026 or 2022 VSIXInstaller.exe found on this machine."
        }
    }
} finally {
    Pop-Location
}
