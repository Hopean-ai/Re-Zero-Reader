// Re-Zero Reader desktop program. Opens the live reader (Cloudflare) in its own window. Every request to the site
// goes through here: online it comes from the site as usual; chapters and audio you download (Chapters → Download)
// are also saved as files in the downloads folder, and with no connection they're read back from there, together
// with a copy of the app itself (saved on every launch), so the program works offline too.
const { app, BrowserWindow, protocol, net, ipcMain, shell, Menu, dialog } = require('electron');
const path = require('node:path');
const fs = require('node:fs');

const SITE = process.env.REZERO_SITE || 'https://rezero-reader-aew.pages.dev';
const ORIGIN = new URL(SITE).origin;
const WAIT_MS = 8000;                                   // a slow network gives way to the saved copy after this

// The windows portable .exe keeps its folder next to itself; otherwise AppData\Local\Re-Zero Reader\Downloads.
const ROOT = process.env.PORTABLE_EXECUTABLE_DIR
  ? path.join(process.env.PORTABLE_EXECUTABLE_DIR, 'Re-Zero Reader downloads')
  : process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Re-Zero Reader', 'Downloads')
  : path.join(app.getPath('userData'), 'Downloads');
// Up to 1.0.1 the folder was Documents/Re-Zero Reader: move what's there (once), so no download is lost.
function moveOldFolder() {
  if (process.env.PORTABLE_EXECUTABLE_DIR) return;
  const old = path.join(app.getPath('documents'), 'Re-Zero Reader');
  if (!fs.existsSync(old)) return;
  try {
    if (!fs.existsSync(ROOT)) {
      fs.mkdirSync(path.dirname(ROOT), { recursive: true });
      try { fs.renameSync(old, ROOT); return; } catch { /* another drive (e.g. Documents in OneDrive): copy instead */ }
    }
    fs.cpSync(old, ROOT, { recursive: true, force: false });
    fs.rmSync(old, { recursive: true, force: true });
  } catch (e) { console.warn('moving the old downloads folder failed', e.message); }
}
const DIRS = { chapters: path.join(ROOT, 'Chapters'), audio: path.join(ROOT, 'Audio'), app: path.join(ROOT, 'App files') };

const safe = s => s.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/^\.+/, '_').slice(0, 150) || '_';
// Where a site URL is kept on disk, and when it's saved: 'download' (only when the app asks for a download),
// 'always' (the app itself and the chapter list), or null (never: sync, cloud voices, translation…).
function fileFor(u) {
  const p = decodeURIComponent(u.pathname);
  if (p.startsWith('/api/audio/part/')) return { file: path.join(DIRS.audio, ...p.slice('/api/audio/part/'.length).split('/').map(safe)), save: 'download', immutable: true };
  if (p.startsWith('/api/chapter/')) return { file: path.join(DIRS.chapters, safe(p.slice('/api/chapter/'.length)) + '.json'), save: 'download' };
  if (p === '/api/toc') return { file: path.join(DIRS.app, 'api', 'toc.json'), save: 'always' };
  if (p.startsWith('/api/')) return null;
  const rel = p.endsWith('/') ? p + 'index.html' : p;
  return { file: path.join(DIRS.app, 'site', ...rel.split('/').filter(Boolean).map(safe)), save: 'always' };
}
const TYPES = { '.json': 'application/json; charset=utf-8', '.mp3': 'audio/mpeg', '.bin': 'application/octet-stream', '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };
const fromFile = file => new Response(fs.readFileSync(file), { headers: { 'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream', 'x-rzr-from': 'folder' } });
function write(file, buf) {
  try { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file + '.part', buf); fs.renameSync(file + '.part', file); } catch (e) { console.warn('save failed', file, e.message); }
}

async function handle(req) {
  const u = new URL(req.url);
  const pass = () => net.fetch(req, { bypassCustomProtocolHandlers: true });
  if (u.origin !== ORIGIN || req.method !== 'GET') return pass();
  const where = fileFor(u);
  if (!where) return pass();
  const { file, save, immutable } = where;
  const have = fs.existsSync(file);
  if (have && immutable) return fromFile(file);         // audio never changes once made
  const wanted = save === 'always' || req.headers.get('x-rzr-download') === '1';
  const fromNet = (async () => {
    const r = await pass();
    if (r.status !== 200 || !wanted) return r;
    const buf = Buffer.from(await r.arrayBuffer());
    write(file, buf);
    return new Response(buf, { status: 200, headers: { 'content-type': r.headers.get('content-type') ?? TYPES[path.extname(file)] ?? 'application/octet-stream' } });
  })();
  if (!have) return fromNet;
  const slow = new Promise(res => setTimeout(() => res('slow'), WAIT_MS));
  const r = await Promise.race([fromNet.catch(() => 'offline'), slow]);
  return typeof r === 'string' ? fromFile(file) : r;
}

// Updates (installed version only; the portable .exe can't replace itself): on each launch the program asks the site
// (/api/desktop/latest.yml, uploaded by .github/workflows/desktop.yml) for a newer version, downloads it in the
// background and installs it when the program closes, or right away if you choose Restart now.
const canUpdate = app.isPackaged && !process.env.PORTABLE_EXECUTABLE_DIR;
let updater = null, asked = false;
function setupUpdates() {
  if (!canUpdate) return;
  ({ autoUpdater: updater } = require('electron-updater'));
  updater.autoInstallOnAppQuit = true;
  updater.on('update-downloaded', async info => {
    const { response } = await dialog.showMessageBox(win, { type: 'info', buttons: ['Restart now', 'Later'], defaultId: 0, cancelId: 1,
      title: 'Update ready', message: `Version ${info.version} of Re-Zero Reader is ready.`, detail: 'Restart now to use it, or it installs when you close the program.' });
    if (response === 0) updater.quitAndInstall(true, true);
  });
  updater.on('error', e => {
    console.warn('update check failed', e?.message);
    if (asked) { asked = false; dialog.showMessageBox(win, { type: 'warning', message: "Couldn't check for updates.", detail: String(e?.message ?? e).slice(0, 300) }); }
  });
  updater.on('update-not-available', () => {
    if (asked) { asked = false; dialog.showMessageBox(win, { type: 'info', message: `You have the latest version (${app.getVersion()}).` }); }
  });
  updater.on('update-available', info => {
    if (asked) { asked = false; dialog.showMessageBox(win, { type: 'info', message: `Downloading version ${info.version}…`, detail: "You'll be asked to restart when it's ready." }); }
  });
  updater.checkForUpdates().catch(() => {});             // offline: nothing happens
}
function checkNow() {
  if (!updater) return dialog.showMessageBox(win, { type: 'info', message: `Version ${app.getVersion()}`, detail: 'The portable program does not update itself: download the new Re-Zero-Reader-Portable.exe from the release.' });
  asked = true;
  updater.checkForUpdates().catch(() => {});
}

let win = null;
function createWindow() {
  win = new BrowserWindow({
    width: 1100, height: 850, minWidth: 360, minHeight: 500, title: 'Re-Zero Reader', backgroundColor: '#121418',
    icon: path.join(__dirname, 'icon.png'),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), autoplayPolicy: 'no-user-gesture-required' },
  });
  win.loadURL(SITE + '/');
  // Links to other sites (a chapter's source page) open in the normal browser.
  win.webContents.setWindowOpenHandler(({ url }) => { shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e, url) => { if (new URL(url).origin !== ORIGIN) { e.preventDefault(); shell.openExternal(url); } });
  // No connection and nothing saved yet (the very first launch must be online).
  win.webContents.on('did-fail-load', (e, code, desc, url, main) => {
    if (main) win.loadURL('data:text/html,' + encodeURIComponent(`<body style="font:16px system-ui;background:#121418;color:#ddd;padding:2rem">
      <h2>Re-Zero Reader</h2><p>Couldn't reach the reader (${desc}). The first launch needs an internet connection; after that it also works offline.</p>
      <button onclick="location.href='${SITE}/'">Try again</button></body>`));
  });
}

const openFolder = () => { fs.mkdirSync(ROOT, { recursive: true }); return shell.openPath(ROOT); };
ipcMain.on('rzr:folder', e => { e.returnValue = ROOT; });
ipcMain.handle('rzr:open', () => openFolder());
ipcMain.handle('rzr:clear', () => { for (const d of [DIRS.chapters, DIRS.audio]) fs.rmSync(d, { recursive: true, force: true }); return true; });

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
  app.whenReady().then(() => {
    moveOldFolder();
    protocol.handle(new URL(SITE).protocol.slice(0, -1), handle);
    const mac = process.platform === 'darwin';
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      ...(mac ? [{ role: 'appMenu' }] : []),
      { label: 'File', submenu: [{ label: 'Open downloads folder', click: openFolder }, { type: 'separator' }, mac ? { role: 'close' } : { role: 'quit' }] },
      { role: 'editMenu' },
      { label: 'View', submenu: [{ role: 'reload' }, { role: 'toggleDevTools' }, { type: 'separator' }, { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { type: 'separator' }, { role: 'togglefullscreen' }] },
      { role: 'windowMenu' },
      { label: 'Help', submenu: [{ label: 'Check for updates', click: checkNow }, { label: `Version ${app.getVersion()}`, enabled: false }] },
    ]));
    createWindow();
    setupUpdates();
    app.on('activate', () => { if (!BrowserWindow.getAllWindows().length) createWindow(); });
  });
  app.on('window-all-closed', () => app.quit());
}
