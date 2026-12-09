; Gemini Coding Bridge - Windows 11 User-Mode Installer (Inno Setup 6)
; Installs gcb-host.exe + Native Messaging manifest under %LOCALAPPDATA%\GeminiCodingBridge
; Registers HKCU\Software\Google\Chrome\NativeMessagingHosts\com.geminicoding.bridge without requiring Admin rights.

#define MyAppName "Gemini Coding Bridge Host"
#ifndef MyAppVersion
  #define MyAppVersion "0.1.2"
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
OutputBaseFilename=GeminiCodingBridge-Host-Setup-v{#MyAppVersion}
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
UninstallDisplayName={#MyAppName}

[Files]
Source: "..\..\host\target\release\gcb-host.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\..\host\target\release\gcb-setup.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "register-host.ps1"; DestDir: "{app}"; Flags: ignoreversion
Source: "unregister-host.ps1"; DestDir: "{app}"; Flags: ignoreversion

[Registry]
Root: HKCU; Subkey: "Software\Google\Chrome\NativeMessagingHosts\{#MyHostName}"; ValueType: string; ValueName: ""; ValueData: "{app}\{#MyHostName}.json"; Flags: uninsdeletekey

[Code]
var
  ExtensionIdPage: TInputQueryWizardPage;

function IsValidChromeExtensionId(const S: String): Boolean;
var
  I: Integer;
  Ch: Char;
begin
  if Length(S) <> 32 then
  begin
    Result := False;
    Exit;
  end;
  for I := 1 to 32 do
  begin
    Ch := S[I];
    if (Ch < 'a') or (Ch > 'p') then
    begin
      Result := False;
      Exit;
    end;
  end;
  Result := True;
end;

procedure InitializeWizard;
begin
  ExtensionIdPage := CreateInputQueryPage(
    wpSelectDir,
    '绑定 Chrome 扩展 ID',
    '请输入已安装的 Gemini Coding Bridge 固定 Chrome 扩展 ID（32 位小写字母 a-p，禁止通配符）',
    '可在 chrome://extensions 开启开发者模式后复制 32 位扩展 ID：'
  );
  ExtensionIdPage.Add('Chrome Extension ID:', False);
end;

function NextButtonClick(CurPageID: Integer): Boolean;
var
  ExtId: String;
begin
  Result := True;
  if CurPageID = ExtensionIdPage.ID then
  begin
    ExtId := Trim(ExtensionIdPage.Values[0]);
    if not IsValidChromeExtensionId(ExtId) then
    begin
      MsgBox('请输入合法的 32 位小写 Chrome 扩展 ID（仅限字符 a-p，不允许使用通配符 *）。', mbError, MB_OK);
      Result := False;
    end;
  end;
end;

procedure CurStepChanged(CurStep: TSetupStep);
var
  ManifestPath, EscapedExePath, ExtId, JsonContent: String;
begin
  if CurStep = ssPostInstall then
  begin
    ExtId := Trim(ExtensionIdPage.Values[0]);
    EscapedExePath := ExpandConstant('{app}\gcb-host.exe');
    StringChangeEx(EscapedExePath, '\', '\\', True);
    ManifestPath := ExpandConstant('{app}\{#MyHostName}.json');

    JsonContent :=
      '{' + #13#10 +
      '  "name": "{#MyHostName}",' + #13#10 +
      '  "description": "Gemini Coding Bridge local host",' + #13#10 +
      '  "path": "' + EscapedExePath + '",' + #13#10 +
      '  "type": "stdio",' + #13#10 +
      '  "allowed_origins": [' + #13#10 +
      '    "chrome-extension://' + ExtId + '/"' + #13#10 +
      '  ]' + #13#10 +
      '}' + #13#10;

    SaveStringToFile(ManifestPath, JsonContent, False);
  end;
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
begin
  if CurUninstallStep = usPostUninstall then
  begin
    DeleteFile(ExpandConstant('{app}\{#MyHostName}.json'));
    if MsgBox('是否同时删除本地项目授权记录与操作审计日志（workspaces.json / journal.jsonl / logs）？', mbConfirmation, MB_YESNO) = IDYES then
    begin
      DelTree(ExpandConstant('{app}'), True, True, True);
    end;
  end;
end;
