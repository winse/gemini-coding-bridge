; Gemini Coding Bridge - Windows 11 User-Mode Unified Setup Installer (Inno Setup 6)
; Ships a single compiled binary (gcb-host.exe) and creates gcb-setup.exe via NTFS hardlink (fallback copy).
; Auto-binds built-in fixed Chrome Extension IDs (zero manual ID input), registers HKCU NativeMessagingHosts,
; adds install dir to User PATH, and launches gcb-setup.exe --auto-setup to download & unpack the official extension.

#define MyAppName "Gemini Coding Bridge"
#ifndef MyAppVersion
  #define MyAppVersion "0.3.65"
#endif
#define MyAppPublisher "Gemini Coding Bridge Contributors"
#define MyHostName "com.geminicoding.bridge"

[Setup]
AppId={{8F3B9D1E-51C8-4E6D-9B42-7C8A9A10E201}
AppName={#MyAppName}
AppVersion={#MyAppVersion}
AppPublisher={#MyAppPublisher}
DefaultDirName={localappdata}\GeminiCodingBridge
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
OutputDir=dist
OutputBaseFilename=GeminiCodingBridge-Setup-v{#MyAppVersion}-windows-x64
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
ChangesEnvironment=yes
UninstallDisplayName={#MyAppName}

[Tasks]
Name: "addtopath"; Description: "将安装目录加入当前用户 PATH（推荐，可在终端直接运行 gcb-setup / gcb-host）"; Flags: checkedonce
Name: "desktopicon"; Description: "在桌面创建 Gemini Coding Bridge Setup 快捷方式"; Flags: unchecked

[Files]
Source: "..\..\host\target\release\gcb-host.exe"; DestDir: "{app}"; Flags: ignoreversion; AfterInstall: EnsureSetupBinaryLink
Source: "register-host.ps1"; DestDir: "{app}"; Flags: ignoreversion
Source: "unregister-host.ps1"; DestDir: "{app}"; Flags: ignoreversion

[Icons]
Name: "{userprograms}\Gemini Coding Bridge\Gemini Coding Bridge Setup"; Filename: "{app}\gcb-setup.exe"
Name: "{userdesktop}\Gemini Coding Bridge Setup"; Filename: "{app}\gcb-setup.exe"; Tasks: desktopicon

[Registry]
Root: HKCU; Subkey: "Software\Google\Chrome\NativeMessagingHosts\{#MyHostName}"; ValueType: string; ValueName: ""; ValueData: "{app}\{#MyHostName}.json"; Flags: uninsdeletekey

[Run]
Filename: "{app}\gcb-setup.exe"; Parameters: "--auto-setup"; Description: "立即下载解压官方 Chrome 扩展并打开设置中心（最后一步在 Chrome 开发者模式加载即可）"; Flags: nowait postinstall skipifsilent
Filename: "{app}\gcb-setup.exe"; Parameters: "download-extension --install-dir ""{app}"" --version v{#MyAppVersion}"; Flags: runhidden waituntilterminated skipifnotsilent

[Code]
function CreateHardLink(lpFileName, lpExistingFileName: string; lpSecurityAttributes: Integer): BOOL;
  external 'CreateHardLinkW@kernel32.dll stdcall';

procedure EnsureSetupBinaryLink;
var
  AppDir, HostExe, SetupExe, ParkedExe: String;
begin
  AppDir := ExpandConstant('{app}');
  HostExe := AppDir + '\gcb-host.exe';
  SetupExe := AppDir + '\gcb-setup.exe';
  if not FileExists(HostExe) then
    Exit;

  if FileExists(SetupExe) then
  begin
    if not DeleteFile(SetupExe) then
    begin
      ParkedExe := AppDir + '\gcb-setup.old.exe';
      DeleteFile(ParkedExe);
      RenameFile(SetupExe, ParkedExe);
    end;
  end;

  if not CreateHardLink(SetupExe, HostExe, 0) then
  begin
    FileCopy(HostExe, SetupExe, False);
  end;
end;

procedure AddDirToUserPath(const DirPath: String);
var
  CurrentPath, UpperPath, UpperDir: String;
begin
  if not RegQueryStringValue(HKEY_CURRENT_USER, 'Environment', 'Path', CurrentPath) then
    CurrentPath := '';

  UpperPath := ';' + UpperCase(CurrentPath) + ';';
  UpperDir := ';' + UpperCase(RemoveBackslashUnlessRoot(DirPath)) + ';';
  if (Pos(UpperDir, UpperPath) > 0) or (Pos(';' + UpperCase(AddBackslash(DirPath)) + ';', UpperPath) > 0) then
    Exit;

  if (CurrentPath <> '') and (CurrentPath[Length(CurrentPath)] <> ';') then
    CurrentPath := CurrentPath + ';';
  CurrentPath := CurrentPath + DirPath;
  RegWriteExpandStringValue(HKEY_CURRENT_USER, 'Environment', 'Path', CurrentPath);
end;

procedure RemoveDirFromUserPath(const DirPath: String);
var
  CurrentPath, Remaining, Entry, NewPath, NormTarget, NormEntry: String;
  P: Integer;
begin
  if not RegQueryStringValue(HKEY_CURRENT_USER, 'Environment', 'Path', CurrentPath) then
    Exit;

  NormTarget := UpperCase(RemoveBackslashUnlessRoot(DirPath));
  Remaining := CurrentPath;
  NewPath := '';

  while Remaining <> '' do
  begin
    P := Pos(';', Remaining);
    if P > 0 then
    begin
      Entry := Copy(Remaining, 1, P - 1);
      Delete(Remaining, 1, P);
    end
    else
    begin
      Entry := Remaining;
      Remaining := '';
    end;

    NormEntry := UpperCase(RemoveBackslashUnlessRoot(Trim(Entry)));
    if (NormEntry <> '') and (NormEntry <> NormTarget) then
    begin
      if NewPath <> '' then
        NewPath := NewPath + ';';
      NewPath := NewPath + Entry;
    end;
  end;

  RegWriteExpandStringValue(HKEY_CURRENT_USER, 'Environment', 'Path', NewPath);
end;

procedure CurStepChanged(CurStep: TSetupStep);
var
  AppDir, ManifestPath, EscapedExePath, JsonContent: String;
begin
  if CurStep = ssPostInstall then
  begin
    AppDir := ExpandConstant('{app}');
    EnsureSetupBinaryLink;

    if WizardIsTaskSelected('addtopath') then
      AddDirToUserPath(AppDir);

    EscapedExePath := AppDir + '\gcb-host.exe';
    StringChangeEx(EscapedExePath, '\', '\\', True);
    ManifestPath := AppDir + '\{#MyHostName}.json';

    JsonContent :=
      '{' + #13#10 +
      '  "name": "{#MyHostName}",' + #13#10 +
      '  "description": "Gemini Coding Bridge local host",' + #13#10 +
      '  "path": "' + EscapedExePath + '",' + #13#10 +
      '  "type": "stdio",' + #13#10 +
      '  "allowed_origins": [' + #13#10 +
      '    "chrome-extension://ffhibmpikdoknekccejhjabgkmjmaplm/",' + #13#10 +
      '    "chrome-extension://ajjkajddpkkbfknjndjgilnjgdgodlia/",' + #13#10 +
      '    "chrome-extension://iggckbceopfedelaaghgppeejbdfdolc/"' + #13#10 +
      '  ]' + #13#10 +
      '}' + #13#10;

    SaveStringToFile(ManifestPath, JsonContent, False);
  end;
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  AppDir: String;
begin
  if CurUninstallStep = usPostUninstall then
  begin
    AppDir := ExpandConstant('{app}');
    DeleteFile(AppDir + '\gcb-setup.exe');
    DeleteFile(AppDir + '\gcb-setup.old.exe');
    DeleteFile(AppDir + '\{#MyHostName}.json');
    RemoveDirFromUserPath(AppDir);
    if MsgBox('是否同时删除已解压的扩展目录、本地项目授权记录与操作审计日志（extension / workspaces.json / journal.jsonl / logs）？', mbConfirmation, MB_YESNO) = IDYES then
    begin
      DelTree(AppDir, True, True, True);
    end;
  end;
end;
