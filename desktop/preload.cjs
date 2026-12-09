const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('duolaworkDesktop', {
  isDesktop: true,
  chooseDirectory: (defaultPath) => ipcRenderer.invoke('dw2:choose-directory', defaultPath),
  revealInFolder: (filePath) => ipcRenderer.invoke('dw2:reveal-in-folder', filePath),
  setTheme: (theme) => ipcRenderer.invoke('dw2:set-theme', theme),
  openPopoutWindow: (opts) => ipcRenderer.invoke('dw2:open-popout', opts),
  setAlwaysOnTop: (alwaysOnTop) => ipcRenderer.invoke('dw2:set-always-on-top', Boolean(alwaysOnTop)),
  setActiveThread: (threadId) => ipcRenderer.send('dw2:active-thread', typeof threadId === 'string' ? threadId : ''),
  showNotification: (notice) => ipcRenderer.invoke('dw2:show-notification', notice),
  onOpenNotice: (callback) => {
    const handler = (_event, payload) => {
      if (typeof callback === 'function') callback(payload);
    };
    ipcRenderer.on('dw2:open-notice', handler);
    return () => ipcRenderer.removeListener('dw2:open-notice', handler);
  },
  getRuntimeMode: () => ipcRenderer.invoke('dw2:get-runtime-mode'),
  previewVisibility: (threadId, rect) => ipcRenderer.send('dw2:preview-visibility', threadId, rect),
  previewCommand: (threadId, action, args) => ipcRenderer.invoke('dw2:preview-command', threadId, action, args),
  onPreviewState: (callback) => {
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on('dw2:preview-state', handler);
    return () => ipcRenderer.removeListener('dw2:preview-state', handler);
  },
  onReaderOpenTab: (callback) => {
    const handler = (_event, payload) => {
      if (typeof callback === 'function') callback(payload);
    };
    ipcRenderer.on('dw2:reader-open-tab', handler);
    return () => ipcRenderer.removeListener('dw2:reader-open-tab', handler);
  }
});
