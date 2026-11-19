; Daemon for Windows: per-user installer (Inno Setup 6) for Daemon (Zeron's app
; with Droid's harness mode), with Droid and the OpenCode Go models set up.
;
; Built by scripts/package-daemon-windows.ps1, which stages the package and
; passes it here:
;   ISCC.exe /DAppVersion=0.2.138 /DArch=x86_64 /DPackageDir=<stage> /DOutputDir=<out> daemon.iss
;
; What lands where on the other computer:
;   {app} (%LOCALAPPDATA%\Programs\Daemon)  zeron.exe, DirectML.dll, droid.exe,
;                                             the VC++ runtime DLLs
;   ~\.factory\settings.json                  Droid's OpenCode Go custom models
;   ~\.factory\feature-flags-snapshot.json    account flags Droid reads under airgap
;   %LOCALAPPDATA%\Zeron\opencode-go.json     where Daemon reads the Go key from
;   %LOCALAPPDATA%\Zeron\ui-settings.json     opens in harness mode
;   HKCU\Environment                          DROID_EXECUTABLE, the flag snapshot
;                                             path, OPENCODE_API_KEY, TINYFISH_API_KEY
; Config files are written only where none exists, so an existing setup on
; that computer is kept. No zeron-update.json: Zeron's in-app updater would
; replace Daemon with Zeron's own release.
;
; The stage carries secrets.iss (the API keys, generated at pack time): this
; installer holds them in plain text, so keep the setup .exe private.

#ifndef AppVersion
  #error AppVersion must be defined (/DAppVersion=x.y.z)
#endif
#ifndef Arch
  #error Arch must be defined (/DArch=x86_64 or /DArch=aarch64)
#endif
#ifndef PackageDir
  #error PackageDir must be defined (/DPackageDir=<staged package directory>)
#endif
#ifndef OutputDir
  #define OutputDir "."
#endif

#include AddBackslash(PackageDir) + "secrets.iss"

#if Arch == "aarch64"
  #define ArchAllowed "arm64"
#else
  #define ArchAllowed "x64compatible"
#endif

[Setup]
; Never change AppId: it identifies the installation across upgrades. It
; differs from Zeron's so both can sit side by side.
AppId={{BF9604BE-E735-4B60-848A-15C152ACC86A}
AppName=Daemon
AppVersion={#AppVersion}
AppVerName=Daemon {#AppVersion}
AppPublisher=Daemon
VersionInfoVersion={#AppVersion}
PrivilegesRequired=lowest
DefaultDirName={autopf}\Daemon
DisableProgramGroupPage=yes
DisableDirPage=auto
DisableReadyPage=yes
ArchitecturesAllowed={#ArchAllowed}
ArchitecturesInstallIn64BitMode={#ArchAllowed}
MinVersion=10.0
OutputDir={#OutputDir}
OutputBaseFilename=daemon-{#AppVersion}-windows-{#Arch}-setup
SetupIconFile=zeron.ico
UninstallDisplayIcon={app}\zeron.exe
UninstallDisplayName=Daemon
WizardStyle=modern
Compression=lzma2/max
SolidCompression=yes
ChangesEnvironment=yes
; A running Daemon (window, engine, Droid's daemon) is closed through the
; Restart Manager before its files are replaced.
CloseApplications=yes
RestartApplications=no

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"; Flags: unchecked

[Files]
Source: "{#PackageDir}\zeron.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#PackageDir}\DirectML.dll"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#PackageDir}\droid.exe"; DestDir: "{app}"; Flags: ignoreversion
; The VC++ runtime zeron.exe links, app-local, for computers without the redistributable.
Source: "{#PackageDir}\msvcp140*.dll"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#PackageDir}\vcruntime140*.dll"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#PackageDir}\LICENSE"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#PackageDir}\THIRD_PARTY_NOTICES.md"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#PackageDir}\licenses\*"; DestDir: "{app}\licenses"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#PackageDir}\factory\settings.json"; DestDir: "{%USERPROFILE}\.factory"; Flags: onlyifdoesntexist uninsneveruninstall
Source: "{#PackageDir}\factory\feature-flags-snapshot.json"; DestDir: "{%USERPROFILE}\.factory"; Flags: onlyifdoesntexist uninsneveruninstall
Source: "{#PackageDir}\zeron\opencode-go.json"; DestDir: "{localappdata}\Zeron"; Flags: onlyifdoesntexist uninsneveruninstall
Source: "{#PackageDir}\zeron\ui-settings.json"; DestDir: "{localappdata}\Zeron"; Flags: onlyifdoesntexist uninsneveruninstall

[Icons]
Name: "{autoprograms}\Daemon"; Filename: "{app}\zeron.exe"
Name: "{autodesktop}\Daemon"; Filename: "{app}\zeron.exe"; Tasks: desktopicon

[Registry]
; Daemon finds Droid through DROID_EXECUTABLE (crates/harness/src/droid/mod.rs).
Root: HKCU; Subkey: "Environment"; ValueType: string; ValueName: "DROID_EXECUTABLE"; ValueData: "{app}\droid.exe"; Flags: uninsdeletevalue
Root: HKCU; Subkey: "Environment"; ValueType: string; ValueName: "FACTORY_FEATURE_FLAGS_SNAPSHOT_PATH"; ValueData: "{%USERPROFILE}\.factory\feature-flags-snapshot.json"; Flags: uninsdeletevalue
#ifdef OpenCodeApiKey
Root: HKCU; Subkey: "Environment"; ValueType: string; ValueName: "OPENCODE_API_KEY"; ValueData: "{#OpenCodeApiKey}"; Flags: uninsdeletevalue
#endif
#ifdef TinyFishApiKey
Root: HKCU; Subkey: "Environment"; ValueType: string; ValueName: "TINYFISH_API_KEY"; ValueData: "{#TinyFishApiKey}"; Flags: uninsdeletevalue
#endif
; zeron:// conversation links, as Zeron's installer registers them.
Root: HKCU; Subkey: "Software\Classes\zeron"; ValueType: string; ValueName: ""; ValueData: "URL:Daemon"; Flags: uninsdeletekey
Root: HKCU; Subkey: "Software\Classes\zeron"; ValueType: string; ValueName: "URL Protocol"; ValueData: ""
Root: HKCU; Subkey: "Software\Classes\zeron\DefaultIcon"; ValueType: string; ValueName: ""; ValueData: """{app}\zeron.exe"",0"
Root: HKCU; Subkey: "Software\Classes\zeron\shell\open\command"; ValueType: string; ValueName: ""; ValueData: """{app}\zeron.exe"" ""%1"""

[Run]
Filename: "{app}\zeron.exe"; Description: "{cm:LaunchProgram,Daemon}"; Flags: nowait postinstall skipifsilent

[UninstallDelete]
Type: files; Name: "{app}\zeron.exe.old"

[Code]
function SetEnvironmentVariable(lpName: String; lpValue: String): BOOL;
  external 'SetEnvironmentVariableW@kernel32.dll stdcall';

{ The finish page's "Launch Daemon" starts zeron.exe from this process, which
  still has the environment it started with. Copy the values just written to
  HKCU\Environment into it, so that first launch finds Droid and the keys. }
procedure CopyUserEnv(Name: String);
var
  Value: String;
begin
  if RegQueryStringValue(HKEY_CURRENT_USER, 'Environment', Name, Value) then
    SetEnvironmentVariable(Name, Value);
end;

procedure CurStepChanged(CurStep: TSetupStep);
begin
  if CurStep = ssPostInstall then
  begin
    CopyUserEnv('DROID_EXECUTABLE');
    CopyUserEnv('FACTORY_FEATURE_FLAGS_SNAPSHOT_PATH');
    CopyUserEnv('OPENCODE_API_KEY');
    CopyUserEnv('TINYFISH_API_KEY');
  end;
end;
