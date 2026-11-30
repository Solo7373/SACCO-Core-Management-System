const { app, BrowserWindow, Tray, Menu, dialog, shell, clipboard, nativeImage } = require('electron');
const { spawn } = require('child_process');
const path = require('path');
const http = require('http');
const net = require('net');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');

const APP_NAME = 'SCMS';
const APP_ID = 'com.sacco.coremanagement';
const DEFAULT_APP_PORT = 18081;
const DEFAULT_DB_PORT = 55432;
const DB_NAME = 'sacco_db';
const DB_USER = 'scms';
const STARTUP_TIMEOUT_MS = 6 * 60 * 1000;

app.setName(APP_NAME);
app.setAppUserModelId(APP_ID);

// Keep all mutable data outside Program Files. SCMS_DATA_DIR makes isolated
// test installations possible without touching the real user's data.
const appDataRoot = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
const dataDir = process.env.SCMS_DATA_DIR
  ? path.resolve(process.env.SCMS_DATA_DIR)
  : path.join(appDataRoot, APP_NAME);
app.setPath('userData', dataDir);

if (!app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}

const paths = {
  data: dataDir,
  config: path.join(dataDir, 'config.json'),
  logs: path.join(dataDir, 'logs'),
  pgData: path.join(dataDir, 'pgdata'),
  pgLog: path.join(dataDir, 'logs', 'postgres.log'),
  backendLog: path.join(dataDir, 'logs', 'backend.log'),
  desktopLog: path.join(dataDir, 'logs', 'desktop.log'),
  backupsLocal: path.join(dataDir, 'backups', 'local'),
  backupsExternal: path.join(dataDir, 'backups', 'external'),
  backupsCloud: path.join(dataDir, 'backups', 'cloud'),
  uploads: path.join(dataDir, 'uploads'),
  secrets: path.join(dataDir, 'secrets'),
  importSql: path.join(dataDir, 'import.sql')
};

let mainWindow = null;
let splashWindow = null;
let tray = null;
let backendProcess = null;
let backendLogStream = null;
let pgBin = null;
let config = null;
let isQuitting = false;
let fatalDialogShown = false;
let trayBalloonShown = false;
let appMenuBuilt = false;

const SPLASH_HTML = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>
  html, body { margin: 0; height: 100%; overflow: hidden; }
  body {
    font-family: "Segoe UI", Arial, sans-serif;
    color: #fff;
    background: linear-gradient(145deg, #e64a19 0%, #bf360c 100%);
    user-select: none;
  }
  .wrap { height: 100%; display: flex; flex-direction: column; align-items: center; justify-content: center; padding: 28px; box-sizing: border-box; text-align: center; }
  .logo { font-size: 46px; font-weight: 800; letter-spacing: 3px; line-height: 1; }
  h1 { font-size: 17px; font-weight: 600; margin: 10px 0 0; }
  .spinner { width: 34px; height: 34px; margin: 22px 0 18px; border: 3px solid rgba(255,255,255,.32); border-top-color: #fff; border-radius: 50%; animation: spin 1s linear infinite; }
  @keyframes spin { to { transform: rotate(360deg); } }
  #status { font-size: 13px; min-height: 20px; margin: 0; }
  .hint { font-size: 11px; opacity: .78; margin-top: 14px; max-width: 390px; line-height: 1.45; }
</style>
</head>
<body>
  <div class="wrap">
    <div class="logo">SCMS</div>
    <h1>SACCO Core Management System</h1>
    <div class="spinner"></div>
    <p id="status">Starting...</p>
    <p class="hint">The first launch can take a few minutes while the local database is prepared. Later launches are faster.</p>
  </div>
</body>
</html>`;

function ensureDirectories() {
  for (const dir of [
    paths.data,
    paths.logs,
    paths.backupsLocal,
    paths.backupsExternal,
    paths.backupsCloud,
    paths.uploads,
    paths.secrets
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function rotateLog(file, maxBytes = 10 * 1024 * 1024) {
  try {
    if (fs.existsSync(file) && fs.statSync(file).size > maxBytes) {
      const old = `${file}.old`;
      try { fs.unlinkSync(old); } catch (e) { /* ignore */ }
      fs.renameSync(file, old);
    }
  } catch (e) { /* logging must never stop startup */ }
}

function logLine(message) {
  const line = `[${new Date().toISOString()}] ${message}`;
  try { fs.appendFileSync(paths.desktopLog, `${line}\n`); } catch (e) { /* ignore */ }
  console.log(line);
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function randomToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString('base64url');
}

function randomRecoveryKey() {
  const hex = crypto.randomBytes(8).toString('hex').toUpperCase();
  return `SCMS-${hex.match(/.{1,4}/g).join('-')}`;
}

function resourceRoot() {
  return app.isPackaged ? process.resourcesPath : path.join(__dirname, 'build');
}

function bundledPath(...parts) {
  return path.join(resourceRoot(), ...parts);
}

function resolvePgBin() {
  const bundled = bundledPath('pgsql', 'bin');
  if (fs.existsSync(path.join(bundled, 'initdb.exe'))) return bundled;

  const system = 'C:\\Program Files\\PostgreSQL\\16\\bin';
  if (fs.existsSync(path.join(system, 'initdb.exe'))) return system;

  throw new Error(
    'The bundled PostgreSQL files are missing. Rebuild the desktop app with ' +
    'desktop/scripts/prepare-runtime.ps1.'
  );
}

function resolveJava() {
  const bundled = bundledPath('runtime', 'bin', 'java.exe');
  if (fs.existsSync(bundled)) return bundled;

  if (process.env.JAVA_HOME) {
    const java = path.join(process.env.JAVA_HOME, 'bin', 'java.exe');
    if (fs.existsSync(java)) return java;
  }

  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    const java = path.join(dir, 'java.exe');
    if (fs.existsSync(java)) return java;
  }

  return null;
}

function resolveBackendJar() {
  const bundled = bundledPath('backend', 'sacco-core-management.jar');
  if (fs.existsSync(bundled)) return bundled;
  return path.join(__dirname, '..', 'target', 'sacco-core-management-1.0-SNAPSHOT.jar');
}

function normalizeConfig(values) {
  return {
    appPort: Number(values.appPort) || DEFAULT_APP_PORT,
    dbPort: Number(values.dbPort) || DEFAULT_DB_PORT,
    dbName: values.dbName || DB_NAME,
    dbUser: values.dbUser || DB_USER,
    dbPassword: values.dbPassword || randomToken(18),
    jwtSecret: values.jwtSecret || randomToken(32),
    recoveryKey: values.recoveryKey || randomRecoveryKey(),
    createdAt: values.createdAt || new Date().toISOString()
  };
}

function loadConfig() {
  if (!fs.existsSync(paths.config)) return null;
  try {
    return normalizeConfig(JSON.parse(fs.readFileSync(paths.config, 'utf8')));
  } catch (error) {
    const bad = `${paths.config}.bad-${Date.now()}`;
    try { fs.renameSync(paths.config, bad); } catch (e) { /* ignore */ }
    logLine(`Invalid config moved to ${bad}: ${error.message}`);
    return null;
  }
}

function saveConfig() {
  fs.writeFileSync(paths.config, JSON.stringify(config, null, 2), { mode: 0o600 });
}

function isPortFree(port) {
  return new Promise(resolve => {
    const server = net.createServer();
    server.unref();
    server.once('error', () => resolve(false));
    server.listen({ port, host: '127.0.0.1', exclusive: true }, () => {
      server.close(() => resolve(true));
    });
  });
}

async function findFreePort(start, attempts) {
  for (let index = 0; index < attempts; index += 1) {
    const port = start + index;
    if (port > 65535) break;
    if (await isPortFree(port)) return port;
  }
  throw new Error(`No free local port was found starting at ${start}.`);
}

async function createConfig() {
  const preferredApp = Number(process.env.SCMS_APP_PORT) || DEFAULT_APP_PORT;
  const preferredDb = Number(process.env.SCMS_DB_PORT) || DEFAULT_DB_PORT;
  return normalizeConfig({
    appPort: await findFreePort(preferredApp, 50),
    dbPort: await findFreePort(preferredDb, 50)
  });
}

function pgEnv() {
  return {
    ...process.env,
    PGPASSWORD: config.dbPassword,
    PGCONNECT_TIMEOUT: '10'
  };
}

function runProcess(executable, args, options = {}) {
  return new Promise(resolve => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let timer = null;

    const child = spawn(executable, args, {
      cwd: options.cwd || paths.data,
      env: options.env || process.env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });

    if (options.timeoutMs) {
      timer = setTimeout(() => {
        timedOut = true;
        try { child.kill(); } catch (e) { /* ignore */ }
      }, options.timeoutMs);
    }

    child.stdout.on('data', data => {
      stdout += data.toString();
      if (stdout.length > 200000) stdout = stdout.slice(-200000);
    });
    child.stderr.on('data', data => {
      stderr += data.toString();
      if (stderr.length > 200000) stderr = stderr.slice(-200000);
    });
    child.on('error', error => {
      if (timer) clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: `${stderr}\n${error.message}`.trim(), timedOut });
    });
    child.on('close', code => {
      if (timer) clearTimeout(timer);
      resolve({ code: code === null ? -1 : code, stdout, stderr, timedOut });
    });
  });
}

function runSilent(executable, args, options = {}) {
  return new Promise(resolve => {
    let timedOut = false;
    let timer = null;

    const child = spawn(executable, args, {
      cwd: options.cwd || paths.data,
      env: options.env || process.env,
      windowsHide: true,
      stdio: 'ignore'
    });

    if (options.timeoutMs) {
      timer = setTimeout(() => {
        timedOut = true;
        try { child.kill(); } catch (e) { /* ignore */ }
      }, options.timeoutMs);
    }

    child.on('error', error => {
      if (timer) clearTimeout(timer);
      resolve({ code: -1, stdout: '', stderr: error.message, timedOut });
    });
    child.on('close', code => {
      if (timer) clearTimeout(timer);
      resolve({ code: code === null ? -1 : code, stdout: '', stderr: '', timedOut });
    });
  });
}

function ensureSuccess(label, result) {
  if (result.code === 0) return;
  const details = (result.stderr || result.stdout || '').trim();
  throw new Error(
    `${label} failed (exit ${result.code})${details ? `:\n${details.slice(-1800)}` : ''}`
  );
}

function createSplash() {
  splashWindow = new BrowserWindow({
    width: 520,
    height: 330,
    frame: false,
    resizable: false,
    movable: true,
    show: true,
    backgroundColor: '#e64a19',
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true
    }
  });
  splashWindow.loadURL(`data:text/html;charset=UTF-8,${encodeURIComponent(SPLASH_HTML)}`);
  splashWindow.on('closed', () => { splashWindow = null; });
}

function setSplashStatus(message) {
  logLine(message);
  if (!splashWindow || splashWindow.isDestroyed()) return;
  splashWindow.webContents.executeJavaScript(
    `(() => { const el = document.getElementById('status'); if (el) el.textContent = ${JSON.stringify(message)}; })()`
  ).catch(() => { /* the splash may still be loading */ });
}

async function postgresStatus() {
  const pgCtl = path.join(pgBin, 'pg_ctl.exe');
  return runProcess(pgCtl, ['-D', paths.pgData, 'status'], { timeoutMs: 10000 });
}

async function startPostgres() {
  const pgCtl = path.join(pgBin, 'pg_ctl.exe');
  // Do not pipe pg_ctl output: the postmaster inherits those handles and keeps
  // the pipe open after pg_ctl exits, which would leave startup waiting
  // forever. The server writes its own diagnostics to postgres.log.
  const result = await runSilent(pgCtl, [
    '-D', paths.pgData,
    '-l', paths.pgLog,
    '-o', `-p ${config.dbPort}`,
    '-w', 'start'
  ], { timeoutMs: 120000 });

  if (result.code !== 0) {
    // Another postmaster may already own this data directory.
    const status = await postgresStatus();
    if (status.code !== 0) ensureSuccess('PostgreSQL start', result);
  }
}

async function waitForPostgres(timeoutMs = 60000) {
  const pgIsReady = path.join(pgBin, 'pg_isready.exe');
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await runProcess(pgIsReady, [
      '-h', '127.0.0.1',
      '-p', String(config.dbPort),
      '-U', config.dbUser
    ], { timeoutMs: 5000 });
    if (result.code === 0) return;
    await delay(500);
  }
  throw new Error('The local database did not become ready. See logs/postgres.log.');
}

async function createDatabase() {
  const createdb = path.join(pgBin, 'createdb.exe');
  const result = await runProcess(createdb, [
    '-h', '127.0.0.1',
    '-p', String(config.dbPort),
    '-U', config.dbUser,
    config.dbName
  ], { env: pgEnv(), timeoutMs: 60000 });
  if (result.code !== 0 && !/already exists/i.test(result.stderr)) {
    ensureSuccess('Database creation', result);
  }
}

async function databaseHasUserTables() {
  const psql = path.join(pgBin, 'psql.exe');
  const result = await runProcess(psql, [
    '-h', '127.0.0.1',
    '-p', String(config.dbPort),
    '-U', config.dbUser,
    '-d', config.dbName,
    '-tAc',
    "SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public' AND table_name <> 'flyway_schema_history'"
  ], { env: pgEnv(), timeoutMs: 30000 });

  return result.code === 0 && Number((result.stdout || '').trim()) > 0;
}

async function importExistingData() {
  if (!fs.existsSync(paths.importSql)) return;

  setSplashStatus('Importing the existing SACCO data...');
  const psql = path.join(pgBin, 'psql.exe');
  const result = await runProcess(psql, [
    '-h', '127.0.0.1',
    '-p', String(config.dbPort),
    '-U', config.dbUser,
    '-d', config.dbName,
    '-v', 'ON_ERROR_STOP=1',
    '-f', paths.importSql
  ], { env: pgEnv(), timeoutMs: 15 * 60 * 1000 });

  if (result.code !== 0) {
    // Do not leave a half-imported database behind.
    const dropdb = path.join(pgBin, 'dropdb.exe');
    await runProcess(dropdb, [
      '-h', '127.0.0.1',
      '-p', String(config.dbPort),
      '-U', config.dbUser,
      '--if-exists',
      config.dbName
    ], { env: pgEnv(), timeoutMs: 60000 });
    await createDatabase();

    const details = (result.stderr || result.stdout || '').trim();
    throw new Error(
      `The existing database could not be imported. The import file was kept at:\n${paths.importSql}` +
      (details ? `\n\n${details.slice(-1800)}` : '')
    );
  }

  const completedName = `import.completed-${new Date().toISOString().replace(/[:.]/g, '-')}.sql`;
  fs.renameSync(paths.importSql, path.join(paths.data, completedName));
  logLine(`Existing database imported successfully (${completedName}).`);
}

async function ensurePostgres() {
  const initialized = fs.existsSync(path.join(paths.pgData, 'PG_VERSION'));

  if (!initialized) {
    setSplashStatus('Creating the local SACCO database...');
    fs.mkdirSync(paths.pgData, { recursive: true });

    const passwordFile = path.join(os.tmpdir(), `scms-pg-${process.pid}.pw`);
    fs.writeFileSync(passwordFile, `${config.dbPassword}\n`, { mode: 0o600 });

    try {
      const initdb = path.join(pgBin, 'initdb.exe');
      const result = await runProcess(initdb, [
        '-D', paths.pgData,
        '-U', config.dbUser,
        '--auth=scram-sha-256',
        `--pwfile=${passwordFile}`,
        '--encoding=UTF8',
        '--locale=C'
      ], { timeoutMs: 180000 });
      ensureSuccess('PostgreSQL initialisation', result);
    } finally {
      try { fs.unlinkSync(passwordFile); } catch (e) { /* ignore */ }
    }

    fs.appendFileSync(
      path.join(paths.pgData, 'postgresql.conf'),
      `\n# SCMS standalone\nlisten_addresses = '127.0.0.1'\nport = ${config.dbPort}\n`
    );

    setSplashStatus('Starting the local database...');
    await startPostgres();
    await waitForPostgres();
    await createDatabase();
    await importExistingData();
    return;
  }

  const status = await postgresStatus();
  if (status.code !== 0) {
    setSplashStatus('Starting the local database...');
    await startPostgres();
  }
  await waitForPostgres();

  // A previous import may have failed after the cluster was created. Retry
  // only when the database is still empty, so a normal installed database is
  // never overwritten by a leftover import file.
  if (fs.existsSync(paths.importSql)) {
    if (await databaseHasUserTables()) {
      logLine(`Import file kept at ${paths.importSql}, but the database already contains tables.`);
    } else {
      await createDatabase();
      await importExistingData();
    }
  }
}

function startBackend() {
  const java = resolveJava();
  if (!java) {
    throw new Error(
      'The bundled Java runtime is missing. Rebuild the desktop app with ' +
      'desktop/scripts/prepare-runtime.ps1.'
    );
  }

  const jar = resolveBackendJar();
  if (!fs.existsSync(jar)) {
    throw new Error(`The backend JAR is missing:\n${jar}\n\nRebuild the desktop app.`);
  }

  rotateLog(paths.backendLog);

  const env = {
    ...process.env,
    SACCO_DB_URL: `jdbc:postgresql://127.0.0.1:${config.dbPort}/${config.dbName}`,
    SACCO_DB_USERNAME: config.dbUser,
    SACCO_DB_PASSWORD: config.dbPassword,
    SACCO_JWT_SECRET: config.jwtSecret,
    SACCO_ADMIN_RECOVERY_KEY: config.recoveryKey,
    // Defaults live under %APPDATA%\SCMS. An administrator can point the
    // external mirror at a USB drive (E:\SCMS-Backups) or the directory-mode
    // cloud target at a synced folder by setting these user environment
    // variables before launching SCMS.
    SACCO_BACKUP_LOCAL_DIR: process.env.SACCO_BACKUP_LOCAL_DIR || paths.backupsLocal,
    SACCO_BACKUP_EXTERNAL_DIR: process.env.SACCO_BACKUP_EXTERNAL_DIR || paths.backupsExternal,
    SACCO_BACKUP_CLOUD_DIR: process.env.SACCO_BACKUP_CLOUD_DIR || paths.backupsCloud,
    SACCO_PG_DUMP: path.join(pgBin, 'pg_dump.exe'),
    GDRIVE_SECRETS_DIR: paths.secrets,
    SACCO_SETUP_ENFORCE: 'true'
  };

  const args = [
    '-Xmx768m',
    '-Dfile.encoding=UTF-8',
    '-jar', jar,
    `--server.port=${config.appPort}`,
    '--server.address=127.0.0.1',
    '--spring.jpa.open-in-view=false'
  ];

  backendLogStream = fs.createWriteStream(paths.backendLog, { flags: 'a' });
  backendLogStream.write(`\n--- Backend start ${new Date().toISOString()} ---\n`);

  backendProcess = spawn(java, args, {
    cwd: paths.data,
    env,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe']
  });

  fs.writeFileSync(path.join(paths.data, 'backend.pid'), String(backendProcess.pid));

  backendProcess.stdout.on('data', data => {
    if (backendLogStream) backendLogStream.write(data);
  });
  backendProcess.stderr.on('data', data => {
    if (backendLogStream) backendLogStream.write(data);
  });

  backendProcess.on('exit', (code, signal) => {
    logLine(`Backend exited (code=${code}, signal=${signal}).`);
    backendProcess = null;
    if (backendLogStream) {
      backendLogStream.end();
      backendLogStream = null;
    }
    try { fs.unlinkSync(path.join(paths.data, 'backend.pid')); } catch (e) { /* ignore */ }

    if (!isQuitting && mainWindow && !mainWindow.isDestroyed()) {
      showFatal(
        'SCMS stopped',
        `The application server stopped unexpectedly (code ${code}).\n\nSee ${paths.backendLog}`
      );
    }
  });

  logLine(`Backend starting with ${java}`);
}

function waitForBackend(timeoutMs = STARTUP_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    let finished = false;

    const finish = error => {
      if (finished) return;
      finished = true;
      if (error) reject(error); else resolve();
    };

    const attempt = () => {
      if (finished) return;

      if (!backendProcess || backendProcess.exitCode !== null) {
        finish(new Error('The application server stopped before it became ready. See logs/backend.log.'));
        return;
      }
      if (Date.now() - startedAt > timeoutMs) {
        finish(new Error('The application server did not become ready within 6 minutes. See logs/backend.log.'));
        return;
      }

      const request = http.get({
        host: '127.0.0.1',
        port: config.appPort,
        path: '/api/setup/status',
        timeout: 3000
      }, response => {
        response.resume();
        if (response.statusCode && response.statusCode < 500) finish();
        else setTimeout(attempt, 1000);
      });

      request.on('error', () => setTimeout(attempt, 1000));
      request.on('timeout', () => {
        request.destroy();
        setTimeout(attempt, 1000);
      });
    };

    attempt();
  });
}

function createMainWindow() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
    return;
  }

  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 960,
    minHeight: 640,
    title: 'SCMS - SACCO Core Management System',
    icon: path.join(__dirname, 'icon.ico'),
    show: false,
    backgroundColor: '#0f172a',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });

  const appUrl = `http://127.0.0.1:${config.appPort}/`;
  let retries = 0;

  mainWindow.webContents.on('did-fail-load', (event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (isQuitting || !isMainFrame) return;
    if (validatedURL && validatedURL.startsWith('http://127.0.0.1:')) {
      retries += 1;
      if (retries <= 20) {
        setTimeout(() => {
          if (mainWindow && !mainWindow.isDestroyed()) mainWindow.loadURL(appUrl);
        }, 1500);
      } else {
        showFatal('SCMS could not load', `The user interface failed to load (${errorCode} ${errorDescription}).`);
      }
    }
  });

  mainWindow.once('ready-to-show', () => {
    if (splashWindow && !splashWindow.isDestroyed()) splashWindow.close();
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.show();
  });

  mainWindow.on('close', event => {
    if (!isQuitting && tray) {
      event.preventDefault();
      mainWindow.hide();
      if (!trayBalloonShown) {
        trayBalloonShown = true;
        try {
          tray.displayBalloon({
            title: 'SCMS is still running',
            content: 'Backups and the local database remain active. Right-click the tray icon to quit.'
          });
        } catch (e) { /* ignore */ }
      }
    }
  });

  mainWindow.on('closed', () => { mainWindow = null; });
  mainWindow.loadURL(appUrl);
}

function showMainWindow() {
  if (isQuitting) return;
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  } else if (config) {
    createMainWindow();
  }
}

function showRecoveryKey() {
  if (!config) return;
  const choice = dialog.showMessageBoxSync({
    type: 'info',
    title: 'SCMS Recovery Key',
    message: 'Administrator recovery key',
    detail: `${config.recoveryKey}\n\nUse this on the sign-in screen if the administrator password is lost. Keep it private.`,
    buttons: ['Copy key', 'Close'],
    defaultId: 0,
    cancelId: 1,
    noLink: true
  });
  if (choice === 0) clipboard.writeText(config.recoveryKey);
}

function buildApplicationMenu() {
  if (appMenuBuilt) return;
  appMenuBuilt = true;

  const template = [
    {
      label: 'File',
      submenu: [
        { label: 'Open Data Folder', click: () => shell.openPath(paths.data) },
        { label: 'Open Logs Folder', click: () => shell.openPath(paths.logs) },
        { type: 'separator' },
        { role: 'quit' }
      ]
    },
    {
      label: 'View',
      submenu: [
        { role: 'reload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' }
      ]
    },
    {
      label: 'Help',
      submenu: [
        { label: 'Show Recovery Key...', click: showRecoveryKey },
        {
          label: 'About SCMS',
          click: () => dialog.showMessageBox({
            type: 'info',
            title: 'About SCMS',
            message: 'SCMS - SACCO Core Management System',
            detail: `Version ${app.getVersion()}\nData folder: ${paths.data}`
          })
        }
      ]
    }
  ];

  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function createTray() {
  let icon;
  try { icon = nativeImage.createFromPath(path.join(__dirname, 'icon.ico')); } catch (e) { /* ignore */ }
  if (!icon || icon.isEmpty()) {
    logLine('Tray icon could not be loaded; closing the window will quit SCMS.');
    return;
  }

  tray = new Tray(icon);
  tray.setToolTip('SCMS - SACCO Core Management System');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Open SCMS', click: showMainWindow },
    { label: 'Open Data Folder', click: () => shell.openPath(paths.data) },
    { label: 'Open Logs Folder', click: () => shell.openPath(paths.logs) },
    { type: 'separator' },
    { label: 'Show Recovery Key...', click: showRecoveryKey },
    { type: 'separator' },
    { label: 'Quit SCMS', click: () => app.quit() }
  ]));

  tray.on('double-click', showMainWindow);
  tray.on('click', showMainWindow);
}

function showFatal(title, detail) {
  if (fatalDialogShown) return;
  fatalDialogShown = true;
  logLine(`${title}: ${detail}`);
  if (splashWindow && !splashWindow.isDestroyed()) splashWindow.close();
  dialog.showErrorBox(title, `${detail}\n\nLogs: ${paths.logs}`);
  app.quit();
}

function waitForExit(child, timeoutMs) {
  return new Promise(resolve => {
    if (!child || child.exitCode !== null) {
      resolve(true);
      return;
    }
    const timer = setTimeout(() => resolve(false), timeoutMs);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

async function stopBackend() {
  const child = backendProcess;
  backendProcess = null;

  if (child && child.exitCode === null) {
    logLine(`Stopping backend process ${child.pid}...`);
    try { child.kill(); } catch (e) { /* ignore */ }
    const exited = await waitForExit(child, 10000);
    if (!exited) {
      await runProcess('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { timeoutMs: 15000 });
    }
  }

  if (backendLogStream) {
    try { backendLogStream.end(); } catch (e) { /* ignore */ }
    backendLogStream = null;
  }
  try { fs.unlinkSync(path.join(paths.data, 'backend.pid')); } catch (e) { /* ignore */ }
}

async function stopPostgres() {
  if (!fs.existsSync(path.join(paths.pgData, 'PG_VERSION'))) return;

  const status = await postgresStatus();
  if (status.code !== 0) return;

  logLine('Stopping local PostgreSQL...');
  const pgCtl = path.join(pgBin, 'pg_ctl.exe');
  const result = await runProcess(pgCtl, [
    '-D', paths.pgData,
    '-m', 'fast',
    '-w', 'stop'
  ], { timeoutMs: 30000 });
  if (result.code !== 0) {
    logLine(`PostgreSQL stop warning: ${(result.stderr || result.stdout || '').trim()}`);
  }
}

async function bootstrap() {
  ensureDirectories();
  rotateLog(paths.desktopLog);
  logLine(`SCMS ${app.getVersion()} starting (${app.isPackaged ? 'packaged' : 'development'}).`);
  logLine(`Data folder: ${paths.data}`);

  createSplash();
  setSplashStatus('Preparing application data...');

  config = loadConfig();
  if (!config) {
    setSplashStatus('Choosing local ports...');
    config = await createConfig();
    logLine(`Created configuration with app port ${config.appPort} and database port ${config.dbPort}.`);
  }
  saveConfig();

  pgBin = resolvePgBin();

  setSplashStatus('Preparing the local database...');
  await ensurePostgres();

  setSplashStatus('Starting the application server...');
  startBackend();
  await waitForBackend();

  setSplashStatus('Opening SCMS...');
  buildApplicationMenu();
  createMainWindow();
  createTray();
  logLine('SCMS is ready.');
}

app.on('second-instance', () => {
  if (app.isReady()) showMainWindow();
});

app.on('before-quit', event => {
  if (isQuitting) return;
  event.preventDefault();
  isQuitting = true;
  logLine('Shutting down SCMS...');

  Promise.resolve()
    .then(stopBackend)
    .then(stopPostgres)
    .catch(error => logLine(`Shutdown error: ${error.message}`))
    .finally(() => {
      if (tray) {
        try { tray.destroy(); } catch (e) { /* ignore */ }
        tray = null;
      }
      app.exit(0);
    });
});

app.on('window-all-closed', () => {
  if (isQuitting) return;
  if (!tray) app.quit();
});

app.whenReady()
  .then(bootstrap)
  .catch(error => {
    showFatal('SCMS could not start', error.message || String(error));
  });
