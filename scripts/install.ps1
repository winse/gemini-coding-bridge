<#
.SYNOPSIS
    Gemini Coding Bridge (gcb-host / gcb-setup) Windows PowerShell Installer.
.DESCRIPTION
    Downloads the latest (or specified) Windows x64 release archive from GitHub Releases,
    verifies SHA256SUMS.txt, extracts gcb-host.exe and gcb-setup.exe to %LOCALAPPDATA%\GeminiCodingBridge,
    optionally adds the install directory to User PATH, and runs registration / agent setup.
.EXAMPLE
    irm https://raw.githubusercontent.com/winse/gemini-coding-bridge/main/scripts/install.ps1 | iex
.EXAMPLE
    .\install.ps1 -ExtensionId "<32-char-id>" -Agent all
#>
[CmdletBinding()]
param(
    [string]$Version = "",
    [string]$InstallDir = (Join-Path $env:LOCALAPPDATA "GeminiCodingBridge"),
    [string]$ExtensionId = "",
    [ValidateSet("", "antigravity", "cursor", "codex", "claude", "auto", "all")]
    [string]$Agent = "",
    [switch]$SkipVerify,
    [switch]$SkipPathUpdate,
    [switch]$SkipRegister,
    [switch]$LaunchSetup
)

$ErrorActionPreference = "Stop"
$Repo = "winse/gemini-coding-bridge"

if ([Net.ServicePointManager]::SecurityProtocol -notmatch "Tls12") {
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
}

$Headers = @{
    "User-Agent" = "gemini-coding-bridge-installer"
    "Accept"     = "application/vnd.github+json"
}

if ([string]::IsNullOrWhiteSpace($Version)) {
    Write-Host "Resolving latest release from GitHub..."
    $Release = Invoke-RestMethod -Uri "https://api.github.com/repos/$Repo/releases/latest" -Headers $Headers
    $Tag = $Release.tag_name
} else {
    $Tag = if ($Version.StartsWith("v")) { $Version } else { "v$Version" }
}

if ([string]::IsNullOrWhiteSpace($Tag)) {
    throw "Failed to resolve release tag."
}

$AssetName = "gemini-coding-bridge-host-$Tag-windows-x64.zip"
$BaseUrl = "https://github.com/$Repo/releases/download/$Tag"
$TempDir = Join-Path ([System.IO.Path]::GetTempPath()) ("gcb-install-" + [Guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $TempDir -Force | Out-Null

try {
    $ZipPath = Join-Path $TempDir $AssetName
    $SumsPath = Join-Path $TempDir "SHA256SUMS.txt"

    Write-Host "Downloading $AssetName ($Tag)..."
    Invoke-WebRequest -Uri "$BaseUrl/$AssetName" -OutFile $ZipPath -Headers $Headers

    if (-not $SkipVerify) {
        Write-Host "Downloading SHA256SUMS.txt..."
        Invoke-WebRequest -Uri "$BaseUrl/SHA256SUMS.txt" -OutFile $SumsPath -Headers $Headers

        $ExpectedHash = $null
        foreach ($Line in Get-Content -Path $SumsPath) {
            if ($Line -match '^\s*([0-9a-fA-F]{64})\s+\*?(.+?)\s*$') {
                if ($Matches[2] -eq $AssetName) {
                    $ExpectedHash = $Matches[1].ToLowerInvariant()
                    break
                }
            }
        }
        if (-not $ExpectedHash) {
            throw "Checksum entry for '$AssetName' not found in SHA256SUMS.txt."
        }

        $ActualHash = (Get-FileHash -Path $ZipPath -Algorithm SHA256).Hash.ToLowerInvariant()
        if ($ActualHash -ne $ExpectedHash) {
            throw "SHA-256 mismatch for $AssetName! Expected: $ExpectedHash, Actual: $ActualHash"
        }
        Write-Host "[OK] SHA-256 verified: $AssetName" -ForegroundColor Green
    }

    $ExtractDir = Join-Path $TempDir "extract"
    Expand-Archive -Path $ZipPath -DestinationPath $ExtractDir -Force

    New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null

    $Binaries = Get-ChildItem -Path $ExtractDir -Recurse -File | Where-Object {
        $_.Name -in @("gcb-host.exe", "gcb-setup.exe")
    }
    if (-not ($Binaries | Where-Object { $_.Name -eq "gcb-host.exe" })) {
        throw "gcb-host.exe not found inside $AssetName."
    }

    foreach ($Bin in $Binaries) {
        $Dest = Join-Path $InstallDir $Bin.Name
        Copy-Item -Path $Bin.FullName -Destination $Dest -Force
        Write-Host "[OK] Installed $Dest" -ForegroundColor Green
    }

    if (-not $SkipPathUpdate) {
        $UserPath = [Environment]::GetEnvironmentVariable("Path", "User")
        $Entries = @()
        if (-not [string]::IsNullOrWhiteSpace($UserPath)) {
            $Entries = $UserPath.Split(";") | Where-Object { -not [string]::IsNullOrWhiteSpace($_) }
        }
        $AlreadyPresent = $Entries | Where-Object { $_.TrimEnd("\") -ieq $InstallDir.TrimEnd("\") }
        if (-not $AlreadyPresent) {
            $NewPath = ($Entries + $InstallDir) -join ";"
            [Environment]::SetEnvironmentVariable("Path", $NewPath, "User")
            $env:Path = "$env:Path;$InstallDir"
            Write-Host "[OK] Added $InstallDir to User PATH" -ForegroundColor Green
        }
    }

    $HostExe = Join-Path $InstallDir "gcb-host.exe"
    $SetupExe = Join-Path $InstallDir "gcb-setup.exe"

    if (-not $SkipRegister) {
        if (-not [string]::IsNullOrWhiteSpace($ExtensionId)) {
            Write-Host "Registering Native Messaging Host (custom ID $ExtensionId + built-in 3-flavor IDs)..."
            & $HostExe register --extension-id $ExtensionId
        } else {
            Write-Host "Auto-registering Native Messaging Host for all 3 built-in extension flavors (zero-copy bind)..."
            & $HostExe register
        }
        & $HostExe doctor
    }

    if (-not [string]::IsNullOrWhiteSpace($Agent) -and (Test-Path $SetupExe)) {
        Write-Host "Installing gcb-dock MCP config for '$Agent'..."
        & $SetupExe install-agent $Agent
    }

    Write-Host ""
    Write-Host "Installation complete ($Tag, windows-x64)." -ForegroundColor Cyan
    Write-Host "Next steps:"
    Write-Host "  1. Download and load your Chrome extension zip from:"
    Write-Host "     https://github.com/$Repo/releases/tag/$Tag"
    Write-Host "     (All 3 official flavor zips auto-bind with zero manual ID copying!)"
    if ([string]::IsNullOrWhiteSpace($Agent)) {
        Write-Host "  2. Auto-detect and connect Cursor / Claude Code / Codex / Antigravity:"
        Write-Host "     gcb-setup install-agent auto"
    }
    Write-Host "  3. (Optional) Initialize an isolated Chrome profile for secondary accounts:"
    Write-Host "     gcb-setup init-profile"

    if ($LaunchSetup -and (Test-Path $SetupExe)) {
        Start-Process -FilePath $SetupExe
    }
}
finally {
    if (Test-Path $TempDir) {
        Remove-Item -Path $TempDir -Recurse -Force -ErrorAction SilentlyContinue
    }
}
