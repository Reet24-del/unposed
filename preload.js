// preload.js — bundled by esbuild into dist/preload.bundle.js.
// Loads Presage's renderer bridge, then exposes a tiny, explicit API for
// saving and deleting the person's own photos. Nothing else is exposed.

'use strict';

require('@smartspectra/node-sdk/preload');

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('unposed', {
    config: () => ipcRenderer.invoke('unposed:config'),
    saveFile: (subdir, name, bytes) => ipcRenderer.invoke('unposed:save-file', { subdir, name, bytes }),
    saveText: (subdir, name, text) => ipcRenderer.invoke('unposed:save-text', { subdir, name, text }),
    openFolder: () => ipcRenderer.invoke('unposed:open-folder'),
    deleteAll: () => ipcRenderer.invoke('unposed:delete-all'),
});
