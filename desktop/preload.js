// Tells the reader it runs in the desktop program: downloads then go to the folder (main.js) and the service worker
// stays off, so every request reaches main.js, which serves saved chapters and audio offline.
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('rzrDesktop', {
  folder: ipcRenderer.sendSync('rzr:folder'),
  openFolder: () => ipcRenderer.invoke('rzr:open'),
  clearDownloads: () => ipcRenderer.invoke('rzr:clear'),
});
