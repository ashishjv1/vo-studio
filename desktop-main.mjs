import {app, BrowserWindow, dialog, Menu, nativeTheme, session} from 'electron';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import {fileURLToPath} from 'node:url';


const HERE = path.dirname(fileURLToPath(import.meta.url));
let mainWindow = null;
let studioModule = null;
let shuttingDown = false;
const SMOKE_TEST = process.argv.includes('--smoke-test');


const lock = app.requestSingleInstanceLock();
if (!lock) app.quit();


const findFreePort = () =>
  new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = typeof address === 'object' && address ? address.port : null;
      probe.close((error) => (error || port == null ? reject(error || new Error('no free port')) : resolve(port)));
    });
  });


const chooseWorkDir = () => {
  if (!app.isPackaged) return HERE;

  // electron-builder's portable target exposes the directory containing the
  // launched EXE. Prefer it—or its parent when the EXE lives in desktop-dist—
  // if an existing VO Studio data folder is already there.
  const portable = process.env.PORTABLE_EXECUTABLE_DIR;
  const candidates = portable ? [portable, path.dirname(portable)] : [];
  for (const candidate of candidates) {
    if (fs.existsSync(path.join(candidate, 'projects')) || fs.existsSync(path.join(candidate, '.vo-studio.json'))) {
      return candidate;
    }
  }

  const documents = path.join(app.getPath('documents'), 'VO Studio');
  fs.mkdirSync(documents, {recursive: true});
  return documents;
};


const waitForStudio = async (url) => {
  let lastError = null;
  for (let attempt = 0; attempt < 80; attempt++) {
    try {
      const response = await fetch(url + '/api/health');
      if (response.ok) return;
      lastError = new Error('health check returned ' + response.status);
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw lastError || new Error('VO Studio did not start');
};


const closeStudio = async () => {
  if (shuttingDown) return;
  shuttingDown = true;
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.hide();
  try {
    await studioModule?.shutdownStudio?.();
  } catch (error) {
    console.error('shutdown failed:', error);
  }
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.destroy();
  app.quit();
};


const createDesktop = async () => {
  const port = await findFreePort();
  const url = `http://127.0.0.1:${port}`;
  const workDir = chooseWorkDir();
  const deepFilter = app.isPackaged
    ? path.join(process.resourcesPath, 'deep-filter.exe')
    : path.join(HERE, 'deep-filter.exe');

  process.env.VO_STUDIO_WORK_DIR = workDir;
  process.argv.push('--port', String(port), '--no-open', '--keep-alive', '--desktop', '--df', deepFilter);
  studioModule = await import('./vo-studio.mjs');
  await waitForStudio(url);

  nativeTheme.themeSource = 'dark';
  Menu.setApplicationMenu(null);
  session.defaultSession.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));

  mainWindow = new BrowserWindow({
    width: 1480,
    height: 920,
    minWidth: 900,
    minHeight: 620,
    show: false,
    autoHideMenuBar: true,
    backgroundColor: '#0A0B0E',
    title: 'VO Studio',
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      devTools: !app.isPackaged,
    },
  });

  const origin = new URL(url).origin;
  mainWindow.webContents.setWindowOpenHandler(() => ({action: 'deny'}));
  mainWindow.webContents.on('will-attach-webview', (event) => event.preventDefault());
  mainWindow.webContents.on('will-navigate', (event, nextUrl) => {
    try {
      if (new URL(nextUrl).origin !== origin) event.preventDefault();
    } catch {
      event.preventDefault();
    }
  });
  mainWindow.once('ready-to-show', () => { if (!SMOKE_TEST) mainWindow?.show(); });
  mainWindow.on('close', (event) => {
    if (shuttingDown) return;
    event.preventDefault();
    void closeStudio();
  });
  await mainWindow.loadURL(url);

  console.log(`desktop data: ${workDir}`);
  if (SMOKE_TEST) {
    const title = await mainWindow.webContents.executeJavaScript('document.title');
    if (title !== 'VO Studio') throw new Error('desktop page did not load correctly');
    console.log('desktop smoke test passed');
    await closeStudio();
  }
};


app.on('second-instance', () => {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
});

app.whenReady().then(createDesktop).catch((error) => {
  console.error(error);
  dialog.showErrorBox('VO Studio could not start', error.stack || error.message);
  app.quit();
});

app.on('window-all-closed', () => {
  if (!shuttingDown) void closeStudio();
});
