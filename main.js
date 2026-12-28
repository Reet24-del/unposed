// main.js — Unposed main process.
//
// 1. Reads the SmartSpectra API key from a local, uncommitted .env file.
// 2. Opens one sandboxed window and wires Presage's renderer IPC bridge.
// 3. Grants camera-only permission to our own bundled page, nothing else.
// 4. Saves photos and blink-test results ONLY when the person presses Save,
//    into their Pictures/Unposed folder, and deletes that folder on request.
//
// Window setup and the camera permission handler follow the pattern in
// Presage's electron-quickstart sample (credited in README.md).

'use strict';

const fs = require('fs');
const path = require('path');
const { app, BrowserWindow, ipcMain, session, shell } = require('electron');
const { bindSmartSpectraIpc } = require('@smartspectra/node-sdk/main');

// ---------------------------------------------------------------- config --

function readEnvFile(file) {
    const out = {};
    if (!fs.existsSync(file)) return out;
    for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
        const line = raw.trim();
        if (!line || line.startsWith('#')) continue;
        const eq = line.indexOf('=');
        if (eq < 1) continue;
        const key = line.slice(0, eq).trim();
        let value = line.slice(eq + 1).trim();
        if ((value.startsWith('"') && value.endsWith('"')) ||
            (value.startsWith("'") && value.endsWith("'"))) {
            value = value.slice(1, -1);
        }
        out[key] = value;
    }
    return out;
}

const env = readEnvFile(path.join(__dirname, '.env'));
const API_KEY = (process.env.SMARTSPECTRA_API_KEY || env.SMARTSPECTRA_API_KEY || '').trim();
const API_KEY_OK = API_KEY.length > 0 && API_KEY !== 'paste-your-key-here';

// Everything Unposed writes lives here, and only after the person presses Save.
function photosRoot() {
    return path.join(app.getPath('pictures'), 'Unposed');
}

// Only allow plain file and folder names (no slashes, no "..").
function safeName(name, fallback) {
    const cleaned = String(name || '').replace(/[^a-zA-Z0-9._-]/g, '').replace(/^\.+/, '');
    return cleaned.length > 0 ? cleaned.slice(0, 80) : fallback;
}

function targetDir(subdir) {
    const root = photosRoot();
    const dir = subdir ? path.join(root, safeName(subdir, 'misc')) : root;
    fs.mkdirSync(dir, { recursive: true });
    return dir;
}

// ------------------------------------------------------------------- IPC --

ipcMain.handle('unposed:config', () => ({
    apiKey: API_KEY_OK ? API_KEY : '',
    apiKeyOk: API_KEY_OK,
    platform: process.platform,
    photosFolder: photosRoot(),
}));

ipcMain.handle('unposed:save-file', (_event, { subdir, name, bytes }) => {
    const dir = targetDir(subdir);
    const file = path.join(dir, safeName(name, `unposed-${Date.now()}.jpg`));
    fs.writeFileSync(file, Buffer.from(bytes));
    return file;
});

ipcMain.handle('unposed:save-text', (_event, { subdir, name, text }) => {
    const dir = targetDir(subdir);
    const file = path.join(dir, safeName(name, `notes-${Date.now()}.txt`));
    fs.writeFileSync(file, String(text), 'utf8');
    return file;
});

ipcMain.handle('unposed:open-folder', async () => {
    const dir = targetDir('');
    await shell.openPath(dir);
    return dir;
});

ipcMain.handle('unposed:delete-all', () => {
    const root = photosRoot();
    if (fs.existsSync(root)) fs.rmSync(root, { recursive: true, force: true });
    return true;
});

// ---------------------------------------------------------------- window --

const DIAGNOSTICS = process.env.SMARTSPECTRA_DIAGNOSTICS === '1';

function createWindow() {
    const win = new BrowserWindow({
        width: 1200,
        height: 820,
        minWidth: 960,
        minHeight: 680,
        backgroundColor: '#14110f',
        title: 'Unposed',
        webPreferences: {
            // dist/preload.bundle.js = Presage's preload bridge + our small
            // save/delete API, bundled by esbuild so the window stays sandboxed.
            preload: path.join(__dirname, 'dist', 'preload.bundle.js'),
            contextIsolation: true,
            sandbox: true,
            nodeIntegration: false,
            // Keep capturing at full speed when another window is in front.
            backgroundThrottling: false,
        },
    });

    bindSmartSpectraIpc(win);

    // Unposed only ever shows its own local page.
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (event) => event.preventDefault());

    win.loadFile(path.join(__dirname, 'index.html'));
    if (DIAGNOSTICS) win.webContents.openDevTools({ mode: 'detach' });
}

app.whenReady().then(() => {
    // Camera only (no microphone), and only for our bundled file:// page.
    session.defaultSession.setPermissionRequestHandler((wc, permission, callback, details) => {
        const url = (details && details.requestingUrl) || (wc && wc.getURL()) || '';
        const mediaTypes = (details && details.mediaTypes) || [];
        const cameraOnly = mediaTypes.length === 1 && mediaTypes[0] === 'video';
        callback(permission === 'media' && cameraOnly && url.startsWith('file://'));
    });

    createWindow();
    app.on('activate', () => {
        if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
});

app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
});
