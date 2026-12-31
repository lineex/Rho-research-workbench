const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('rhoUpdater', {
  getState: () => ipcRenderer.invoke('rho-updates:get-state'),
  check: () => ipcRenderer.invoke('rho-updates:check'),
  download: () => ipcRenderer.invoke('rho-updates:download'),
  cancel: () => ipcRenderer.invoke('rho-updates:cancel'),
  install: () => ipcRenderer.invoke('rho-updates:install'),
  setPrefs: patch => ipcRenderer.invoke('rho-updates:set-prefs', patch),
  openUrl: url => ipcRenderer.invoke('rho-updates:open-url', url),
  showFile: () => ipcRenderer.invoke('rho-updates:show-file'),
  subscribe: callback => {
    const listener = (_event, state) => callback(state);
    ipcRenderer.on('rho-updates:state', listener);
    return () => ipcRenderer.off('rho-updates:state', listener);
  },
});
