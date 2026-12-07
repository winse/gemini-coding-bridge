[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$ExtensionId,

    [Parameter(Mandatory = $false)]
    [string]$HostExePath = "",

    [Parameter(Mandatory = $false)]
    [string]$InstallDir = "$env:LOCALAPPDATA\GeminiCodingBridge"
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

# Validate strict 32-char Chrome Extension ID (a-p lowercase); forbid wildcards
if ($ExtensionId -notmatch '^[a-p]{32}$') {
    throw "Invalid Chrome Extension ID '$ExtensionId'. Expected exact 32 lowercase characters [a-p] (wildcards are forbidden)."
}

if ([string]::IsNullOrWhiteSpace($HostExePath)) {
    $HostExePath = Join-Path $InstallDir "gcb-host.exe"
}

$ResolvedExe = [System.IO.Path]::GetFullPath($HostExePath)
if (-not (Test-Path -LiteralPath $ResolvedExe -PathType Leaf)) {
    throw "Host executable not found at '$ResolvedExe'. Build or copy gcb-host.exe first."
}

New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null

$ManifestPath = Join-Path $InstallDir "com.geminicoding.bridge.json"
$ManifestObject = [ordered]@{
    name            = "com.geminicoding.bridge"
    description     = "Gemini Coding Bridge local host"
    path            = $ResolvedExe
    type            = "stdio"
    allowed_origins = @(
        "chrome-extension://$ExtensionId/"
    )
}

$JsonUtf8NoBom = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText(
    $ManifestPath,
    ($ManifestObject | ConvertTo-Json -Depth 5),
    $JsonUtf8NoBom
)

$RegistryKeyPath = "HKCU:\Software\Google\Chrome\NativeMessagingHosts\com.geminicoding.bridge"
if (-not (Test-Path -LiteralPath $RegistryKeyPath)) {
    New-Item -Path $RegistryKeyPath -Force | Out-Null
}
Set-ItemProperty -LiteralPath $RegistryKeyPath -Name "(Default)" -Value $ManifestPath

Write-Host "[OK] Registered com.geminicoding.bridge in HKCU"
Write-Host "     Manifest : $ManifestPath"
Write-Host "     Host EXE : $ResolvedExe"
Write-Host "     Origin   : chrome-extension://$ExtensionId/"
