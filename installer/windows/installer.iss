; Gemini Coding Bridge - Windows 11 User-Mode Installer (Inno Setup 6)
; Installs gcb-host.exe + Native Messaging manifest under %LOCALAPPDATA%\GeminiCodingBridge
; Registers HKCU\Software\Google\Chrome\NativeMessagingHosts\com.geminicoding.bridge without requiring Admin rights.

#define MyAppName "Gemini Coding Bridge Host"
#ifndef MyAppVersion
  #define MyAppVersion "0.3.0"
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
    '绑定 Chrome 扩展 ID（留空自动零拷贝绑定）',
    '留空将自动绑定官方全部三风味固定扩展 ID（google / chatgpt / all）；仅需额外绑定自建或商店版 ID 时填写。',
    '可选：输入自定义 32 位小写 Chrome 扩展 ID（仅限字符 a-p，禁止通配符 *；默认留空直接点下一步）：'
  );
  ExtensionIdPage.Add('Chrome Extension ID (可选，留空自动绑定三风味):', False);
end;

function NextButtonClick(CurPageID: Integer): Boolean;
var
  ExtId: String;
begin
  Result := True;
  if CurPageID = ExtensionIdPage.ID then
  begin
    ExtId := Trim(ExtensionIdPage.Values[0]);
    if (ExtId <> '') and (not IsValidChromeExtensionId(ExtId)) then
    begin
      MsgBox('请输入合法的 32 位小写 Chrome 扩展 ID（仅限字符 a-p，不允许使用通配符 *），或留空以自动绑定官方三风味固定 ID。', mbError, MB_OK);
      Result := False;
    end;
  end;
end;

procedure CurStepChanged(CurStep: TSetupStep);
var
  ManifestPath, EscapedExePath, ExtId, OriginsJson, JsonContent: String;
  BuiltinIds: array[0..2] of String;
  I: Integer;
  FirstOrigin: Boolean;
begin
  if CurStep = ssPostInstall then
  begin
    ExtId := Trim(ExtensionIdPage.Values[0]);
    EscapedExePath := ExpandConstant('{app}\gcb-host.exe');
    StringChangeEx(EscapedExePath, '\', '\\', True);
    ManifestPath := ExpandConstant('{app}\{#MyHostName}.json');

    BuiltinIds[0] := 'ffhibmpikdoknekccejhjabgkmjmaplm';
    BuiltinIds[1] := 'ajjkajddpkkbfknjndjgilnjgdgodlia';
    BuiltinIds[2] := 'iggckbceopfedelaaghgppeejbdfdolc';

    OriginsJson := '';
    FirstOrigin := True;
    if ExtId <> '' then
    begin
      OriginsJson := '    "chrome-extension://' + ExtId + '/"';
      FirstOrigin := False;
    end;
    for I := 0 to 2 do
    begin
      if BuiltinIds[I] <> ExtId then
      begin
        if not FirstOrigin then
          OriginsJson := OriginsJson + ',' + #13#10;
        OriginsJson := OriginsJson + '    "chrome-extension://' + BuiltinIds[I] + '/"';
        FirstOrigin := False;
      end;
    end;

    JsonContent :=
      '{' + #13#10 +
      '  "name": "{#MyHostName}",' + #13#10 +
      '  "description": "Gemini Coding Bridge local host",' + #13#10 +
      '  "path": "' + EscapedExePath + '",' + #13#10 +
      '  "type": "stdio",' + #13#10 +
      '  "allowed_origins": [' + #13#10 +
      OriginsJson + #13#10 +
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
