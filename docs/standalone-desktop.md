# SCMS standalone desktop (one PC)

SCMS can be installed as a single Windows application for one computer. The
installer contains the Java runtime, PostgreSQL and the backend, so the target
PC does not need Java, PostgreSQL, Node.js, a console window or Task Scheduler
entries.

The application always binds to loopback only:

| Service | Default address |
| --- | --- |
| SCMS web UI and API | `http://127.0.0.1:18081` |
| Private PostgreSQL | `127.0.0.1:55432` |

If either port is already in use, the launcher selects the next free port and
stores it in `config.json`. Other computers cannot reach the desktop app.

## What works offline

Core SACCO work runs entirely against the private local database:

- members, accounts, savings, shares, loans and collections
- collateral, inventory, compliance, reports and audit history
- local PostgreSQL snapshots and the external-drive mirror
- first-run setup, staff sign-in and the go-live checklist

SMS, WhatsApp, voice, Gmail and Google Drive are the only internet-dependent
features. Outbound reminders and cloud backups work when the PC has internet and
the provider credentials have been configured. When a provider is not configured
or the connection is down, the operation is skipped or queued rather than
blocking the rest of the application.

Google Drive and Gmail are connected from the first-run wizard or **System
Settings**. Africa's Talking and Meta WhatsApp credentials are read from Windows
user environment variables (`AT_USERNAME`, `AT_API_KEY`, `WA_ACCESS_TOKEN`,
`WA_PHONE_NUMBER_ID` and related values); see
[`system-setup.md`](system-setup.md#5-environment-variables). Set them before
launching SCMS and restart the app after changing them. Sender IDs, reminder
channels, templates and quiet hours are configured in the app.

| Capability | No internet | With internet |
| --- | --- | --- |
| Core SACCO operations | Yes | Yes |
| Local and external-drive backups | Yes | Yes |
| Google Drive / cloud backup upload | Queued locally | Yes, after credentials and a target are configured |
| SMS, WhatsApp and voice reminders | Skipped and logged | Yes, after provider credentials are configured |
| Gmail email reminders | Skipped and logged | Yes, after the Google OAuth connection is configured |
| Provider connection tests and test sends | Not possible | Yes |
| Delivery reports and incoming webhooks | No | Requires a public tunnel or relay |

The app listens on loopback, so Africa's Talking and Meta cannot call webhooks
on the PC directly. Outbound sending is unaffected. Delivery reports, incoming
SMS and incoming WhatsApp messages need a public HTTPS route such as a tunnel or
a small relay in front of the PC. See the provider guides for the callback
tokens and allow-lists.

## Install

Build or obtain `desktop/dist/SCMS-Setup-1.0.0.exe`, then run it. The installer
is per-user, installs under `%LOCALAPPDATA%\Programs\SCMS`, and creates Desktop
and Start Menu shortcuts. It is unsigned, so Windows SmartScreen may warn on the
first run.

To start the app, double-click the **SCMS** shortcut, or run
`%LOCALAPPDATA%\Programs\SCMS\SCMS.exe` directly from the install folder. No
terminal, command prompt, system Java, or system PostgreSQL is needed. From the
source folder, `Run SCMS.cmd` starts or focuses the installed app as well.

The Visual C++ runtime DLLs that PostgreSQL needs are installed next to the
bundled PostgreSQL binaries, so the target PC does not need a separate Microsoft
Visual C++ Redistributable installation.

The first launch creates the private PostgreSQL cluster. This can take a minute
or two; later launches are faster. Closing the window keeps SCMS running in the
notification area so scheduled backups and reminders continue. Use **Quit SCMS**
in the tray menu to stop the backend and PostgreSQL cleanly.

## Data locations

Everything writable lives under the current Windows user's roaming profile:

| Path | Contents |
| --- | --- |
| `%APPDATA%\SCMS\config.json` | Random database password, JWT signing key, recovery key and chosen ports. Protect this file. |
| `%APPDATA%\SCMS\pgdata\` | Private PostgreSQL cluster. |
| `%APPDATA%\SCMS\uploads\` | Member photos and documents. |
| `%APPDATA%\SCMS\backups\local\` | Automatic Tier 1 snapshots. |
| `%APPDATA%\SCMS\backups\external\` | Tier 2 mirror. |
| `%APPDATA%\SCMS\backups\cloud\` | Local staging / directory cloud target. |
| `%APPDATA%\SCMS\secrets\` | Google Drive and Gmail credentials uploaded through setup. |
| `%APPDATA%\SCMS\logs\` | `desktop.log`, `backend.log` and `postgres.log`. |
| `%APPDATA%\SCMS\import.sql` | One-time restore file used on first launch, then renamed. |

Do not commit `config.json`, `import.sql`, `uploads`, `backups`, `secrets` or the
installer to Git.

The default external-folder mirror is on the same disk. To keep a second copy on
a USB drive, set a user environment variable before launching SCMS, for example
`SACCO_BACKUP_EXTERNAL_DIR=E:\SCMS-Backups`. The folder is created on the first
backup. For a directory-mode cloud target that is synced by another client, set
`SACCO_BACKUP_CLOUD_DIR` the same way.

The administrator recovery key is available from **Show Recovery Key...** in the
tray menu and the Help menu. Use it from **Forgot password or locked out?** on
the sign-in screen if the administrator password is lost.

## Migrate the current database

The source installation and its PostgreSQL server must be available while the
export runs. Run the export when staff are not entering transactions, so the
database snapshot and the copied uploads belong to the same point in time.

```powershell
# Set the source password for this shell only. Do not save it in a file.
$env:PGPASSWORD = "your-current-postgres-password"

powershell -NoProfile -ExecutionPolicy Bypass `
  -File desktop\scripts\export-current-data.ps1 `
  -SourcePort 8080 `
  -SourceDatabase sacco_db
```

The script:

1. writes a plain SQL dump to `%APPDATA%\SCMS\import.sql` with `--no-owner` and
   `--no-privileges`;
2. clears old cloud backup queue rows and machine-specific Drive/Gmail
   connection flags so the new installation starts cleanly;
3. copies the current `uploads` folder to `%APPDATA%\SCMS\uploads`.

Keep a copy of the old `backups` folder until the standalone installation has
been verified. The old application can continue running until then.

On the first launch with `import.sql` present, SCMS initialises the private
cluster, restores the dump, renames the file to
`import.completed-<timestamp>.sql`, and then starts the backend. If the import
fails, the database is recreated empty, the file is kept, and the next launch
retries while the database is still empty. The error is shown on screen and in
`logs\desktop.log`.

After signing in:

1. confirm member, savings, loan and audit counts;
2. change the administrator password if the old factory password is still in
   use;
3. reconnect Google Drive and Gmail in **System Settings**;
4. run **Backup now** and check the local and cloud results;
5. remove the old scheduled tasks only after the standalone app has been
   verified.

## Build the installer (development PC only)

Build prerequisites:

- Windows 10 or 11 x64
- JDK 21 with `jlink`
- PostgreSQL 16 installed at `C:\Program Files\PostgreSQL\16` (or pass a
  different path to the runtime script)
- Maven 3.9+
- Node.js 20+

```powershell
cd desktop
npm install
npm run build:win
```

`build:win` runs the standalone Maven profile, creates a private JRE with
`jlink`, copies PostgreSQL `bin`, `lib` and `share`, stages the backend JAR, and
builds the NSIS installer.

| Output | Purpose |
| --- | --- |
| `desktop/dist/SCMS-Setup-1.0.0.exe` | Installer for the target PC. |
| `desktop/dist/win-unpacked/SCMS.exe` | Unpacked test build. |

`npm run build:dir` produces only the unpacked build. The standalone Maven
profile writes to `target-standalone/`, so a development backend already
running from `target/` does not lock the build on Windows.

## Upgrade and uninstall

Installing a newer `SCMS-Setup-*.exe` over the existing per-user installation
replaces the program files and keeps `%APPDATA%\SCMS` intact. Back up
`config.json` and the data folder before upgrading.

The uninstaller removes the program files but deliberately leaves
`%APPDATA%\SCMS` in place. Remove that folder manually only after taking a
backup, because it contains the database, uploads and credentials.

## Troubleshooting

- **The window does not open:** read `%APPDATA%\SCMS\logs\desktop.log` and
  `backend.log`; check that another SCMS instance is not already running.
- **A port is busy:** SCMS chooses the next free port and records it in
  `config.json`; no manual change is normally needed.
- **PostgreSQL does not start:** read `logs\postgres.log`. Do not delete
  `pgdata` unless you have a current backup.
- **Drive or Gmail shows disconnected after migration:** expected. Reconnect
  the account in **System Settings**; credentials from the old machine are
  deliberately not copied.
- **Cloud queue is not moving:** configure a Drive folder or cloud target first.
  The queue stays paused while no target is configured, then resumes
  automatically. Use **Retry cloud queue** in Backups to process it immediately.
- **A reminder was skipped:** confirm the channel is configured and the PC has
  internet. Failed rows can be retried from the Reminders workspace.
