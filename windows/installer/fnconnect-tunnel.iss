; FN Connect Tunnel - Windows installer (Inno Setup 7)
; Built by scripts/build-installer.ps1:
;   ISCC.exe /DSourceDir=<stage> /DOutputDir=<dist> /DAppVersion=0.1.0 installer\fnconnect-tunnel.iss

#ifndef SourceDir
  #error SourceDir is not defined
#endif
#ifndef OutputDir
  #define OutputDir "..\dist"
#endif
#ifndef AppVersion
  #define AppVersion "0.1.0"
#endif

#define AppName "FN Connect Tunnel"
#define AppPublisher "FN Tunnel"

[Setup]
AppId={{6C7E4B52-9A31-4F0D-8C6E-2B5A1D7E9F40}
AppName={#AppName}
AppVersion={#AppVersion}
AppPublisher={#AppPublisher}
DefaultDirName={localappdata}\FNTunnel
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
OutputDir={#OutputDir}
OutputBaseFilename=FNConnectTunnel-Setup-{#AppVersion}
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
UninstallDisplayIcon={app}\node.exe
CloseApplications=no

[Languages]
Name: "chinesesimplified"; MessagesFile: "compiler:Languages\ChineseSimplified.isl"
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"; Flags: unchecked
; checkedonce: default-on for a fresh install, but do not force the Run value
; back on during an upgrade after the user toggled auto-start from the tray.
Name: "autostart"; Description: "Start with Windows"; GroupDescription: "Other:"; Flags: checkedonce

[Files]
Source: "{#SourceDir}\*"; DestDir: "{app}"; Excludes: "TunHost.exe"; Flags: recursesubdirs createallsubdirs ignoreversion
; The TUN host runs as a service, so its image is locked while it runs. Let
; Setup register a restart replace instead of failing on the in-use file.
Source: "{#SourceDir}\bin\TunHost.exe"; DestDir: "{app}\bin"; Flags: ignoreversion restartreplace
Source: "{#SourceDir}\config.example.json"; DestDir: "{app}"; DestName: "config.json"; Flags: onlyifdoesntexist uninsneveruninstall

[Icons]
; Shortcuts launch the windowless tray host, not node.exe (which shows a console).
Name: "{group}\{#AppName}"; Filename: "{app}\bin\FNTunnel.exe"; WorkingDir: "{app}"
Name: "{autodesktop}\{#AppName}"; Filename: "{app}\bin\FNTunnel.exe"; WorkingDir: "{app}"; Tasks: desktopicon

[Registry]
; Per-user boot entry points at the tray host; --minimized suppresses the welcome balloon.
Root: HKCU; Subkey: "Software\Microsoft\Windows\CurrentVersion\Run"; ValueType: string; ValueName: "FNTunnel"; ValueData: """{app}\bin\FNTunnel.exe"" --minimized"; Flags: uninsdeletevalue; Tasks: autostart

[Run]
Filename: "{app}\bin\FNTunnel.exe"; WorkingDir: "{app}"; Description: "Start {#AppName}"; Flags: nowait postinstall skipifsilent

[Code]
function WebView2RuntimeInstalled(): Boolean;
var
  Version: String;
begin
  Result :=
    (RegQueryStringValue(HKLM, 'SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}', 'pv', Version) and (Version <> '') and (Version <> '0.0.0.0')) or
    (RegQueryStringValue(HKLM, 'SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}', 'pv', Version) and (Version <> '') and (Version <> '0.0.0.0')) or
    (RegQueryStringValue(HKCU, 'SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}', 'pv', Version) and (Version <> '') and (Version <> '0.0.0.0'));
end;

// The TUN host runs as a service, so its image is locked while it runs and a
// plain overwrite would fail (or only take effect after a reboot). Windows does
// allow renaming a running image, so move it aside right before Setup copies
// the new file. The service keeps running the old image until the app restarts
// it, and the client refuses to use a host whose version is stale.
procedure CurStepChanged(CurStep: TSetupStep);
var
  OldFile, BackupFile: String;
  ResultCode: Integer;
begin
  if CurStep <> ssInstall then Exit;
  OldFile := ExpandConstant('{app}\bin\TunHost.exe');
  if not FileExists(OldFile) then Exit;
  BackupFile := OldFile + '.old';
  if FileExists(BackupFile) then DeleteFile(BackupFile);
  Exec('cmd.exe', '/c move /Y "' + OldFile + '" "' + BackupFile + '"',
       '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
end;

procedure InitializeWizard();
begin
  if not WebView2RuntimeInstalled() then
    MsgBox('WebView2 Runtime was not detected. The embedded login bridge needs it;' + #13#10 +
           'everything else still works. Install it from https://developer.microsoft.com/microsoft-edge/webview2/',
           mbInformation, MB_OK);
end;
