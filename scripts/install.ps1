<#
.SYNOPSIS
    Gemini Coding Bridge All-in-One Windows PowerShell Installer.
.DESCRIPTION
    Downloads the unified Windows x64 Setup archive from GitHub Releases, verifies SHA256SUMS.txt,
    installs the single binary gcb-host.exe + gcb-setup.exe hardlink to %LOCALAPPDATA%\GeminiCodingBridge,
    adds it to User PATH, and invokes `gcb-setup.exe install` to download, SHA-256 verify, and extract
    the official Chrome extension into %LOCALAPPDATA%\GeminiCodingBridge\extension and auto-bind
    Chrome Native Messaging (zero manual Extension ID copying).
.EXAMPLE
    irm https://raw.githubusercontent.com/winse/gemini-coding-bridge/main/scripts/install.ps1 | iex
.EXAMPLE
    .\install.ps1 -Agent auto -OpenDir
#>
[CmdletBinding()]
param(
    [string]$Version = "",
    [string]$InstallDir = (Join-Path $env:LOCALAPPDATA "GeminiCodingBridge"),
    [string]$ExtensionZip = "",
    [string]$ExtensionId = "",
    [ValidateSet("", "antigravity", "cursor", "codex", "claude", "auto", "all")]
    [string]$Agent = "",
    [switch]$SkipVerify,
    [switch]$SkipExtension,
    [switch]$SkipPathUpdate,
    [switch]$SkipRegister,
    [switch]$OpenDir,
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

$AssetName = "GeminiCodingBridge-Setup-$Tag-windows-x64.zip"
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

    $HostBin = Get-ChildItem -Path $ExtractDir -Recurse -File | Where-Object {
        $_.Name -eq "gcb-host.exe"
    } | Select-Object -First 1
    if (-not $HostBin) {
        throw "gcb-host.exe not found inside $AssetName."
    }

    $HostExe = Join-Path $InstallDir "gcb-host.exe"
    $SetupExe = Join-Path $InstallDir "gcb-setup.exe"
    Copy-Item -Path $HostBin.FullName -Destination $HostExe -Force
    Write-Host "[OK] Installed $HostExe" -ForegroundColor Green

    if (Test-Path -LiteralPath $SetupExe) {
        Remove-Item -LiteralPath $SetupExe -Force -ErrorAction SilentlyContinue
    }
    try {
        New-Item -ItemType HardLink -Path $SetupExe -Target $HostExe -Force | Out-Null
    } catch {
        Copy-Item -Path $HostExe -Destination $SetupExe -Force
    }
    Write-Host "[OK] Linked $SetupExe -> gcb-host.exe" -ForegroundColor Green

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

    $SetupArgs = @(
        "install",
        "--version", $Tag,
        "--install-dir", $InstallDir,
        "--data-dir", $InstallDir,
        "--no-copy-host"
    )
    if (-not [string]::IsNullOrWhiteSpace($ExtensionZip)) {
        $SetupArgs += @("--extension-zip", $ExtensionZip)
    }
    if (-not [string]::IsNullOrWhiteSpace($ExtensionId)) {
        $SetupArgs += @("--extension-id", $ExtensionId)
    }
    if (-not [string]::IsNullOrWhiteSpace($Agent)) {
        $SetupArgs += @("--agent", $Agent)
    }
    if ($SkipExtension) {
        $SetupArgs += "--skip-extension"
    }
    if ($SkipRegister) {
        $SetupArgs += "--skip-register"
    }
    if ($SkipVerify) {
        $SetupArgs += "--skip-verify"
    }
    if ($OpenDir) {
        $SetupArgs += "--open-dir"
    }

    & $SetupExe @SetupArgs
    if ($LASTEXITCODE -ne 0) {
        throw "gcb-setup install exited with code $LASTEXITCODE."
    }

    if ($LaunchSetup -and (Test-Path $SetupExe)) {
        Start-Process -FilePath $SetupExe
    }
}
finally {
    if (Test-Path $TempDir) {
        Remove-Item -Path $TempDir -Recurse -Force -ErrorAction SilentlyContinue
    }
}
