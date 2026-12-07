import { PermissionMode } from '../native/client';

export const NATIVE_HOST_ID = 'com.geminicoding.bridge';
export const DEFAULT_WINDOWS_INSTALL_DIR = '%LOCALAPPDATA%\\GeminiCodingBridge';
export const DEFAULT_WINDOWS_EXE_PATH = '%LOCALAPPDATA%\\GeminiCodingBridge\\gcb-host.exe';
export const DEV_BUILD_EXE_PATH = '.\\host\\target\\release\\gcb-host.exe';

export interface SetupFormModel {
  extensionId: string;
  hostExeSourcePath: string;
  installDir: string;
  initialWorkspacePath: string;
  mode: PermissionMode;
  autoSend: boolean;
  agentAllowedCommandsText: string;
  cloudConsent: boolean;
}

export interface SetupValidationResult {
  valid: boolean;
  extensionIdValid: boolean;
  hostPathValid: boolean;
  consentValid: boolean;
  errors: string[];
}

/**
 * Validates the 32-character lowercase Chrome Extension ID `[a-p]{32}` (no wildcards).
 */
export function isValidChromeExtensionId(id: string): boolean {
  return /^[a-p]{32}$/.test(id.trim());
}

export function validateSetupForm(form: SetupFormModel): SetupValidationResult {
  const errors: string[] = [];
  const extensionIdValid = isValidChromeExtensionId(form.extensionId);
  if (!extensionIdValid) {
    errors.push('Chrome 扩展 ID 必须为 32 位小写字母（字符范围 a–p，禁止通配符 *）');
  }

  const hostPathValid = form.hostExeSourcePath.trim().length > 0 && !form.hostExeSourcePath.includes('\0');
  if (!hostPathValid) {
    errors.push('请填写有效的本地 gcb-host.exe 可执行文件路径');
  }

  const consentValid = form.cloudConsent;
  if (!consentValid) {
    errors.push('请勾选确认知悉项目代码片段与命令摘要将随会话发送至 Gemini 网页端');
  }

  return {
    valid: extensionIdValid && hostPathValid && consentValid,
    extensionIdValid,
    hostPathValid,
    consentValid,
    errors,
  };
}

export function parseAllowedCommandSignatures(raw: string): string[] {
  return raw
    .split(/\r?\n|,/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function escapePsSingleQuoted(val: string): string {
  return val.replace(/'/g, "''");
}

function normalizePowerShellPathExpr(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (/^%LOCALAPPDATA%/i.test(trimmed)) {
    const suffix = trimmed.replace(/^%LOCALAPPDATA%/i, '');
    return `$env:LOCALAPPDATA + '${escapePsSingleQuoted(suffix)}'`;
  }
  return `'${escapePsSingleQuoted(trimmed)}'`;
}

/**
 * Generates a self-contained, zero-admin PowerShell initialization script that:
 * 1. Copies gcb-host.exe to the target install directory (if source != destination)
 * 2. Invokes `gcb-host.exe register` to write com.geminicoding.bridge.json + HKCU registry + optional initial workspace
 * 3. Runs `gcb-host.exe doctor` to verify readiness immediately
 */
export function buildPowerShellSetupScript(form: SetupFormModel): string {
  const extId = form.extensionId.trim();
  const installExpr = normalizePowerShellPathExpr(
    form.installDir.trim() || DEFAULT_WINDOWS_INSTALL_DIR,
  );
  const srcExpr = normalizePowerShellPathExpr(form.hostExeSourcePath.trim());
  const wsTrimmed = form.initialWorkspacePath.trim();

  const lines: string[] = [
    '# Gemini Coding Bridge 一键初始化注册脚本 (Windows 11 · 当前用户 HKCU 无需管理员权限)',
    '$ErrorActionPreference = "Stop"',
    `$InstallDir = ${installExpr}`,
    `$SourceExe = [System.IO.Path]::GetFullPath((${srcExpr}))`,
    'if (-not (Test-Path -LiteralPath $SourceExe -PathType Leaf)) {',
    '  throw "未找到 gcb-host.exe: $SourceExe （请先执行 cd host && cargo build --release 或检查路径）"',
    '}',
    'New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null',
    '$TargetExe = Join-Path $InstallDir "gcb-host.exe"',
    'if ($SourceExe.ToLowerInvariant() -ne $TargetExe.ToLowerInvariant()) {',
    '  Copy-Item -LiteralPath $SourceExe -Destination $TargetExe -Force',
    '}',
  ];

  const regArgs = [
    `'register'`,
    `'--extension-id'`,
    `'${escapePsSingleQuoted(extId)}'`,
    `'--install-dir'`,
    `$InstallDir`,
    `'--data-dir'`,
    `$InstallDir`,
  ];

  if (wsTrimmed) {
    regArgs.push(`'--workspace'`, normalizePowerShellPathExpr(wsTrimmed));
  }

  lines.push(`& $TargetExe ${regArgs.join(' ')}`);
  lines.push(`& $TargetExe 'doctor' '--install-dir' $InstallDir '--data-dir' $InstallDir`);
  lines.push(
    'Write-Host "`n[完成] 本地 Native Host 注册与自检通过！请切回浏览器初始化页面点击「检测 Host 握手」。" -ForegroundColor Green',
  );

  return lines.join('\n');
}

export function buildDirectHostCliCommand(form: SetupFormModel): string {
  const extId = form.extensionId.trim();
  const exe = form.hostExeSourcePath.trim() || DEFAULT_WINDOWS_EXE_PATH;
  const ws = form.initialWorkspacePath.trim();
  const wsPart = ws ? ` --workspace "${ws.replace(/"/g, '\\"')}"` : '';
  return `"${exe}" register --extension-id ${extId}${wsPart}`;
}

export function buildManifestPreviewJson(form: SetupFormModel): string {
  const installBase = (form.installDir.trim() || DEFAULT_WINDOWS_INSTALL_DIR).replace(/\\+$/, '');
  const exePath = `${installBase}\\gcb-host.exe`;
  const extId = form.extensionId.trim() || '<32位扩展ID>';
  return JSON.stringify(
    {
      name: NATIVE_HOST_ID,
      description: 'Gemini Coding Bridge local host',
      path: exePath,
      type: 'stdio',
      allowed_origins: [`chrome-extension://${extId}/`],
    },
    null,
    2,
  );
}
