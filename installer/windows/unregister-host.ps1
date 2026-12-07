[CmdletBinding()]
param(
    [Parameter(Mandatory = $false)]
    [string]$InstallDir = "$env:LOCALAPPDATA\GeminiCodingBridge",

    [Parameter(Mandatory = $false)]
    [switch]$PurgeData
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$RegistryKeyPath = "HKCU:\Software\Google\Chrome\NativeMessagingHosts\com.geminicoding.bridge"
if (Test-Path -LiteralPath $RegistryKeyPath) {
    Remove-Item -LiteralPath $RegistryKeyPath -Recurse -Force
    Write-Host "[OK] Removed registry key: $RegistryKeyPath"
} else {
    Write-Host "[INFO] Registry key not present: $RegistryKeyPath"
}

$ManifestPath = Join-Path $InstallDir "com.geminicoding.bridge.json"
$ExePath = Join-Path $InstallDir "gcb-host.exe"

foreach ($File in @($ManifestPath, $ExePath)) {
    if (Test-Path -LiteralPath $File) {
        Remove-Item -LiteralPath $File -Force
        Write-Host "[OK] Removed file: $File"
    }
}

if ($PurgeData -and (Test-Path -LiteralPath $InstallDir)) {
    Remove-Item -LiteralPath $InstallDir -Recurse -Force
    Write-Host "[OK] Purged local state and logs directory: $InstallDir"
} else {
    Write-Host "[INFO] Preserved workspace authorizations and logs in '$InstallDir' (pass -PurgeData to delete)."
}
