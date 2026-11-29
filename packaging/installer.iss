; Inno Setup script for AudioSphere (compiled by packaging/build.py --installer).
#define AppName "AudioSphere"
#define AppVersion "0.1.0"

[Setup]
AppId={{6F0B8D1E-4C58-4C0A-9D52-0A11D10F0E01}
AppName={#AppName}
AppVersion={#AppVersion}
AppPublisher=AudioSphere
DefaultDirName={autopf}\{#AppName}
DefaultGroupName={#AppName}
DisableProgramGroupPage=yes
; Per-user by default (no admin prompt); the user may choose all-users.
PrivilegesRequired=lowest
PrivilegesRequiredOverridesAllowed=dialog
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
OutputDir=..\dist
OutputBaseFilename=AudioSphere-Setup-{#AppVersion}
Compression=lzma2/normal
SolidCompression=yes
UninstallDisplayIcon={app}\AudioSphere.exe
WizardStyle=modern

[Tasks]
Name: "desktopicon"; Description: "Create a desktop shortcut"; Flags: unchecked

[Files]
Source: "..\dist\AudioSphere\*"; DestDir: "{app}"; Flags: recursesubdirs ignoreversion

[Icons]
Name: "{autoprograms}\{#AppName}"; Filename: "{app}\AudioSphere.exe"
Name: "{autodesktop}\{#AppName}"; Filename: "{app}\AudioSphere.exe"; Tasks: desktopicon

[Run]
Filename: "{app}\AudioSphere.exe"; Description: "Start {#AppName}"; Flags: nowait postinstall skipifsilent

[UninstallDelete]
; Compiled-code cache only; the user's isolated voice files are left alone.
Type: filesandordirs; Name: "{localappdata}\AudioSphere\numba-cache"
