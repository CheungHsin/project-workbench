const { contextBridge, ipcRenderer } = require('electron');

/** 向界面开放有限的项目操作，不暴露通用 IPC 或 Node API。 */
const invoke =
  (channel) =>
  async (...args) => {
    const response = await ipcRenderer.invoke(channel, ...args);
    if (!response.ok) {
      const error = new Error(response.error);
      if (response.code) error.code = response.code;
      throw error;
    }
    return response.data;
  };
contextBridge.exposeInMainWorld('devdock', {
  getState: invoke('library:get'),
  chooseFolder: invoke('project:choose'),
  detectProject: invoke('project:detect'),
  getProjectInfo: invoke('project:info'),
  listProjectConfigs: invoke('project:config-list'),
  readProjectConfig: invoke('project:config-read'),
  saveProjectConfig: invoke('project:config-save'),
  saveProject: invoke('project:save'),
  removeProject: invoke('project:remove'),
  setFavorite: invoke('project:favorite'),
  startProject: invoke('project:start'),
  stopProject: invoke('project:stop'),
  restartProject: invoke('project:restart'),
  stopAll: invoke('project:stop-all'),
  getLogs: invoke('project:logs'),
  getPortInfo: invoke('project:port-info'),
  terminatePortOwner: invoke('project:terminate-port-owner'),
  releasePortAndStart: invoke('project:release-port-and-start'),
  clearLogs: invoke('project:clear-logs'),
  openFolder: invoke('project:open-folder'),
  openUrl: invoke('project:open-url'),
  saveCategory: invoke('category:save'),
  removeCategory: invoke('category:remove'),
  saveSettings: invoke('settings:save'),
  getEnvironment: invoke('environment:check'),
  exportLibrary: invoke('library:export'),
  importLibrary: invoke('library:import'),
  onEvent(callback) {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('devdock:event', listener);
    return () => ipcRenderer.removeListener('devdock:event', listener);
  },
});
