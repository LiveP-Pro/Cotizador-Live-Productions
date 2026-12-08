'use strict';
const { contextBridge, ipcRenderer } = require('electron');
const configArg = process.argv.find(arg => arg.startsWith('--live-desktop-config='));
const config = configArg ? JSON.parse(configArg.slice('--live-desktop-config='.length)) : {};
contextBridge.exposeInMainWorld('LiveDesktop', Object.freeze({
  product: config.product,
  version: config.version,
  saveFiles: files => ipcRenderer.invoke('live:save-files', files)
}));
