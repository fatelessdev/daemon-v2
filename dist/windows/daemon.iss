; Daemon for Windows: per-user installer (Inno Setup 6) for Daemon, the zgx
; interface (apps/zgx, its `daemon` feature) with Droid, as dist/windows/
; zeron.iss installs Zeron's zgx release (/DZgx=1).
;
; Built by scripts/package-daemon-windows.ps1, which stages the package and
; passes it here:
;   ISCC.exe /DAppVersion=0.3.9 /DFileVersion=0.3.9 /DArch=x86_64 /DPackageDir=<stage> /DOutputDir=<out> daemon.iss
;
; What lands where:
;   {app} (%LOCALAPPDATA%\Programs\Daemon)  Daemon.exe, the VC++ runtime DLLs, licences,
;                                             beta\<v>\ (ui, plugins-builtin, engine\zeron.exe,
;                                             bin\droid.exe)
;   ~\bin\droid.exe                           the same Droid, so a session's own `droid`
;                                             calls run the build Daemon runs (5.33 Q2 a)
;   %LOCALAPPDATA%\Daemon\opencode-go.json    copied from %LOCALAPPDATA%\Zeron on the
;                                             first install, where Daemon reads the Go key from
; No zeron-update.json: nothing updates Daemon from Zeron's feed. Nothing in
; HKCU\Environment: Daemon gives itself its data folder, port and Droid
; (apps/zgx/src/daemon_identity.rs). User data is never removed.

#ifndef AppVersion
  #error AppVersion must be defined (/DAppVersion=x.y.z)
#endif
#ifndef FileVersion
  #define FileVersion AppVersion
#endif
#ifndef Arch
  #error Arch must be defined (/DArch=x86_64)
#endif
#ifndef PackageDir
  #error PackageDir must be defined (/DPackageDir=<staged package directory>)
#endif
#ifndef OutputDir
  #define OutputDir "."
#endif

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
VersionInfoVersion={#FileVersion}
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
UninstallDisplayIcon={app}\Daemon.exe
UninstallDisplayName=Daemon
WizardStyle=modern
Compression=lzma2/max
SolidCompression=yes
; A running Daemon's window is closed through the Restart Manager before its
; files are replaced. Its engine, the Droid daemon it keeps on 37643, Droid's
; exec sessions and their mcp-proxies have no window, so the Restart Manager
; can't shut them and Setup rolls back (exit 5, seen 2026-11-20): [Code]'s
; StopDaemon stops them first.
CloseApplications=yes
RestartApplications=no

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"; Flags: unchecked

[InstallDelete]
; The GPUI Daemon's files (retired upstream at fee8cfa1).
Type: files; Name: "{app}\zeron.exe"
Type: files; Name: "{app}\zeron.exe.old"
Type: files; Name: "{app}\DirectML.dll"

[Files]
Source: "{#PackageDir}\Daemon.exe"; DestDir: "{app}"; Flags: ignoreversion
; The VC++ runtime the interface and the engine link, app-local.
Source: "{#PackageDir}\msvcp140*.dll"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#PackageDir}\vcruntime140*.dll"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#PackageDir}\LICENSE"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#PackageDir}\THIRD_PARTY_NOTICES.md"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#PackageDir}\licenses\*"; DestDir: "{app}\licenses"; Flags: ignoreversion recursesubdirs createallsubdirs
; The interface's scripts, plugins, engine and Droid, by version (zeron.iss).
Source: "{#PackageDir}\beta\*"; DestDir: "{app}\beta"; Flags: ignoreversion recursesubdirs createallsubdirs
; The same Droid over ~\bin\droid.exe, the one there set aside first when
; Windows holds it (a running Droid: MEMORY.md install-new-builds).
Source: "{#PackageDir}\beta\{#AppVersion}\bin\droid.exe"; DestDir: "{%USERPROFILE}\bin"; Flags: ignoreversion uninsneveruninstall; BeforeInstall: SetAsideDroid
; The Go allowance's key source (crates/engine/src/opencode_go.rs), carried
; from the GPUI Daemon's data folder once.
Source: "{localappdata}\Zeron\opencode-go.json"; DestDir: "{localappdata}\Daemon"; Flags: external skipifsourcedoesntexist onlyifdoesntexist uninsneveruninstall

[Icons]
Name: "{autoprograms}\Daemon"; Filename: "{app}\Daemon.exe"
Name: "{autodesktop}\Daemon"; Filename: "{app}\Daemon.exe"; Tasks: desktopicon

[Registry]
; zeron:// conversation links, opened by Daemon (5.33 A3).
Root: HKCU; Subkey: "Software\Classes\zeron"; ValueType: string; ValueName: ""; ValueData: "URL:Daemon"; Flags: uninsdeletekey
Root: HKCU; Subkey: "Software\Classes\zeron"; ValueType: string; ValueName: "URL Protocol"; ValueData: ""
Root: HKCU; Subkey: "Software\Classes\zeron\DefaultIcon"; ValueType: string; ValueName: ""; ValueData: """{app}\Daemon.exe"",0"
Root: HKCU; Subkey: "Software\Classes\zeron\shell\open\command"; ValueType: string; ValueName: ""; ValueData: """{app}\Daemon.exe"" ""%1"""

[Run]
Filename: "{app}\Daemon.exe"; Description: "{cm:LaunchProgram,Daemon}"; Flags: nowait postinstall skipifsilent

[UninstallDelete]
; The interface's folder, whichever versions were installed (zeron.iss).
Type: filesandordirs; Name: "{app}\beta"

[Code]
{ Every process run from the install folder stopped (Daemon.exe, its
  engine, the bundled Droid and what they started), by path, so another
  install's zeron.exe or droid.exe is left alone. Before Setup looks for
  files in use, and before an uninstall. }
procedure StopDaemon(Dir: String);
var
  Script: String;
  Code: Integer;
begin
  if not DirExists(Dir) then
    exit;
  Script := '$d = ''' + AddBackslash(Dir) + '''; ' +
    'Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($d, [StringComparison]::OrdinalIgnoreCase) } | ' +
    'ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }; Start-Sleep -Milliseconds 500';
  Exec(ExpandConstant('{sys}\WindowsPowerShell\v1.0\powershell.exe'),
    '-NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "' + Script + '"',
    '', SW_HIDE, ewWaitUntilTerminated, Code);
  Log('StopDaemon: stopped what ran from ' + Dir + ' (exit ' + IntToStr(Code) + ')');
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
begin
  StopDaemon(ExpandConstant('{app}'));
  Result := '';
end;

function InitializeUninstall(): Boolean;
begin
  StopDaemon(ExpandConstant('{app}'));
  Result := True;
end;

{ ~\bin\droid.exe is replaced, not kept: deleted when it can be, else (a
  running Droid holds it) renamed aside to droid.exe.old, which the next
  install deletes once nothing holds it. }
procedure SetAsideDroid;
var
  Droid, Aside: String;
begin
  Droid := ExpandConstant('{%USERPROFILE}\bin\droid.exe');
  Aside := Droid + '.old';
  if FileExists(Aside) then
    DeleteFile(Aside);
  if FileExists(Droid) and not DeleteFile(Droid) then
  begin
    if FileExists(Aside) then
      Aside := Droid + '.old-' + GetDateTimeString('yyyymmddhhnnss', #0, #0);
    if not RenameFile(Droid, Aside) then
      RaiseException('Could not replace ' + Droid + ': it is in use and could not be renamed aside');
  end;
end;
