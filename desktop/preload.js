const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("electronAPI", {
  getAppVersion: () => ipcRenderer.invoke("get-app-version"),
  // 未来可以添加更多的桌面端特定交互逻辑
});

console.log("DeerFlow Preload Initialized");
