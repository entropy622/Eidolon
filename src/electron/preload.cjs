const { contextBridge, ipcRenderer } = require('electron');

const channels = new Set([
  'eidolon-state',
  'eidolon-transition',
  'eidolon-chat',
  'eidolon-portrait',
  'eidolon-error',
  'avatar-cue',
  'avatar-state',
  'avatar-gaze',
  'avatar-settings',
]);

contextBridge.exposeInMainWorld('eidolon', {
  invoke: (command, args = {}) => ipcRenderer.invoke('eidolon:invoke', command, args),
  listen: async (name, callback) => {
    if (!channels.has(name)) throw new Error('未知事件频道：' + name);
    const listener = (_event, payload) => callback({ payload });
    ipcRenderer.on(name, listener);
    return () => ipcRenderer.removeListener(name, listener);
  },
});
