#requires -Version 7.3
[CmdletBinding()]
param(
    [ValidateSet('Release', 'Debug')]
    [string]$Configuration = 'Release',
    [switch]$SkipNodeBuild,
    [switch]$Install
)

& (Join-Path $PSScriptRoot 'build-vs.ps1') -Configuration $Configuration -SkipNodeBuild:$SkipNodeBuild -Install:$Install
