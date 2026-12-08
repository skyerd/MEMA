const { contextBridge, ipcRenderer } = require("electron");

let progressListener = null;

contextBridge.exposeInMainWorld("mema", {
  describe: () => ipcRenderer.invoke("setup:describe"),
  probe: (target) => ipcRenderer.invoke("setup:probe", target),
  install: (request) => ipcRenderer.invoke("setup:install", request),
  uninstall: (request) => ipcRenderer.invoke("setup:uninstall", request),
  openInstalled: (root) => ipcRenderer.invoke("app:open-installed", root),
  chooseFolder: (defaultPath) => ipcRenderer.invoke("dialog:chooseFolder", defaultPath),
  openPath: (target) => ipcRenderer.invoke("shell:openPath", target),
  info: () => ipcRenderer.invoke("app:info"),
  quit: () => ipcRenderer.invoke("app:quit"),
  onProgress: (callback) => {
    if (progressListener) ipcRenderer.removeListener("setup:progress", progressListener);
    progressListener = (_event, stage) => callback(stage);
    ipcRenderer.on("setup:progress", progressListener);
  },
  offProgress: () => {
    if (progressListener) {
      ipcRenderer.removeListener("setup:progress", progressListener);
      progressListener = null;
    }
  }
});
