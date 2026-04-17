const { app, BrowserWindow, dialog } = require("electron");
const path = require("path");
const { spawn } = require("child_process");
const http = require("http");
const httpProxy = require("http-proxy");
const crypto = require("crypto");
const fs = require("fs");

// 硬核全局错误捕获：如果应用在最早期崩溃，直接弹窗显示原因
process.on("uncaughtException", (error) => {
  const message = error instanceof Error ? error.stack : String(error);
  if (app.isReady()) {
    dialog.showErrorBox("Main Process Error", message);
  } else {
    // 如果 app 还没准备好，尝试写一个临时文件到当前目录
    fs.writeFileSync(path.join(process.cwd(), "fatal-error.log"), message);
  }
  app.quit();
});

// 环境变量加载逻辑
const envPaths = [
  path.join(__dirname, "..", ".env"), // 开发环境：项目根目录
  path.join(app.getPath("userData"), ".env"), // 生产环境：应用配置目录
];

envPaths.forEach(p => {
  if (require("fs").existsSync(p)) {
    console.log("Loading env from:", p);
    require("dotenv").config({ path: p });
  }
});

// 端口映射
const PORTS = {
  FRONTEND: 3000,
  BACKEND: 8001,
  PROXY: 2026
};

// 单实例锁定：防止多个应用实例同时运行导致端口冲突
const gotTheLock = app.requestSingleInstanceLock();

if (!gotTheLock) {
  console.log("Another instance is already running. Quitting...");
  app.quit();
}

// 子进程存储
let sidecars = {
  frontend: null,
  backend: null
};
let mainWindow;

// 代理服务器
const proxy = httpProxy.createProxyServer({});

function startSidecars() {
  const isPackaged = app.isPackaged;
  const rootDir = isPackaged 
    ? path.join(process.resourcesPath, "app-sidecars")
    : path.join(__dirname, "..");
  
  // 环境变量准备
  const authSecret = crypto.randomBytes(16).toString("hex");
  const configPath = path.join(rootDir, "config.yaml");

  // 1. 启动后端 (PyInstaller 生成的二进制文件)
  const backendBinaryName = process.platform === "win32" ? "deer-flow-backend.exe" : "deer-flow-backend";
  const backendPath = isPackaged
    ? path.join(rootDir, "backend", backendBinaryName)
    : path.join(rootDir, "backend", "dist", backendBinaryName);
  
  const frontendPath = isPackaged
    ? path.join(rootDir, "frontend", "server.js")
    : path.join(rootDir, "frontend", ".next", "standalone", "server.js");

  // --- 路径探测 (已结案，移除弹窗) ---
  
  console.log("Starting backend sidecar:", backendPath);
  console.log("Using config path:", configPath);
  
  // 生产环境下强制修复执行权限
  if (isPackaged && fs.existsSync(backendPath)) {
    try {
      fs.chmodSync(backendPath, 0o755);
    } catch (e) {
      console.error("Failed to set executable permission:", e);
    }
  }

  if (!fs.existsSync(backendPath)) {
    console.error("CRITICAL: Backend binary NOT FOUND at", backendPath);
  }

  // 确保日志目录存在
  const userDataPath = app.getPath("userData");
  if (!fs.existsSync(userDataPath)) {
    fs.mkdirSync(userDataPath, { recursive: true });
  }

  // 配置日志持久化
  const logPath = path.join(userDataPath, "sidecar.log");
  const logStream = fs.createWriteStream(logPath, { flags: "a" });
  logStream.write(`\n--- Session Start: ${new Date().toISOString()} ---\n`);
  
  sidecars.backend = spawn(backendPath, [], {
    cwd: rootDir,
    env: {
      ...process.env,
      DEER_FLOW_CONFIG_PATH: configPath,
      DEER_FLOW_GATEWAY_PORT: PORTS.BACKEND.toString(),
      DEER_FLOW_GATEWAY_HOST: "127.0.0.1"
    }
  });

  sidecars.backend.on("error", (err) => {
    console.error("Failed to start backend:", err);
    dialog.showErrorBox("Backend Process Error", `Failed to start backend: ${err.message}\nPath: ${backendPath}`);
  });

  sidecars.backend.stdout.on("data", (data) => {
    console.log(`[Backend] ${data}`);
    logStream.write(`[Backend] ${data}`);
  });
  sidecars.backend.stderr.on("data", (data) => {
    console.error(`[Backend ERR] ${data}`);
    logStream.write(`[Backend ERR] ${data}`);
  });

  sidecars.backend.on("exit", (code) => {
    if (code !== 0 && code !== null) {
      dialog.showErrorBox("Backend Process Crashed", `Backend exited with code ${code}. Check sidecar.log for details.`);
    }
  });

  // 2. 启动前端 (Next.js Standalone)
  if (!fs.existsSync(frontendPath)) {
    console.error("CRITICAL: Frontend server NOT FOUND at", frontendPath);
  }

  sidecars.frontend = spawn(process.execPath, [frontendPath], {
    cwd: path.dirname(frontendPath),
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: "1", // 关键：让 Electron 表现得像真正的 Node
      PORT: PORTS.FRONTEND.toString(),
      HOSTNAME: "127.0.0.1",
      BETTER_AUTH_SECRET: authSecret,
      BETTER_AUTH_BASE_URL: `http://localhost:${PORTS.PROXY}`,
      SKIP_ENV_VALIDATION: "1" 
    }
  });

  sidecars.frontend.on("error", (err) => {
    dialog.showErrorBox("Frontend Process Error", `Failed to start frontend: ${err.message}`);
  });

  sidecars.frontend.on("exit", (code) => {
    if (code !== 0 && code !== null) {
      dialog.showErrorBox("Frontend Process Crashed", `Frontend exited with code ${code}. Check sidecar.log for details.`);
    }
  });

  sidecars.frontend.stdout.on("data", (data) => {
    console.log(`[Frontend] ${data}`);
    logStream.write(`[Frontend] ${data}`);
  });
  sidecars.frontend.stderr.on("data", (data) => {
    console.error(`[Frontend ERR] ${data}`);
    logStream.write(`[Frontend ERR] ${data}`);
  });
}

function startProxy() {
  const server = http.createServer((req, res) => {
    let targetPort = PORTS.FRONTEND;
    let url = req.url;

    // 路由分发逻辑
    if (url.startsWith("/api/langgraph/")) {
      targetPort = PORTS.BACKEND;
      // 重写路径：/api/langgraph/threads -> /api/threads
      req.url = url.replace("/api/langgraph/", "/api/");
    } else if (
      url.startsWith("/api/agents") ||
      url.startsWith("/api/threads") ||
      url.startsWith("/api/models") ||
      url.startsWith("/api/mcp") ||
      url.startsWith("/api/memory") ||
      url.startsWith("/api/skills")
    ) {
      targetPort = PORTS.BACKEND;
    }
    
    proxy.web(req, res, { target: `http://127.0.0.1:${targetPort}` }, (err) => {
      console.error("Proxy error:", err);
      if (!res.headersSent) {
        res.writeHead(502);
        res.end("Service temporarily unavailable");
      }
    });
  });

  server.on("error", (e) => {
    if (e.code === "EADDRINUSE") {
      console.error(`ERROR: Port ${PORTS.PROXY} is already in use.`);
      // 弹出提示并退出，而不是挂掉主进程
      app.quit();
    }
  });

  server.listen(PORTS.PROXY, "127.0.0.1", () => {
    console.log(`Proxy server listening on http://127.0.0.1:${PORTS.PROXY}`);
  });
}

function stopSidecars() {
  console.log("Stopping all sidecars...");
  if (sidecars.backend) sidecars.backend.kill();
  if (sidecars.frontend) sidecars.frontend.kill();
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1280,
    height: 800,
    title: "DeerFlow Desktop",
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  // 默认开启开发者工具
  win.webContents.openDevTools();

  // 等待服务就绪（简单轮询或延时）
  setTimeout(() => {
    win.loadURL(`http://127.0.0.1:${PORTS.PROXY}`);
  }, 5000);
}

app.whenReady().then(() => {
  startSidecars();
  startProxy();
  createWindow();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("window-all-closed", () => {
  stopSidecars();
  if (process.platform !== "darwin") app.quit();
});

app.on("quit", () => {
  stopSidecars();
});

// 全局异常处理，防止出现数十个报错窗口
process.on("uncaughtException", (error) => {
  console.error("Uncaught Exception in Main Process:", error);
  stopSidecars();
  // 仅在非开发环境退出，防止开发时调试被打断
  if (app.isPackaged) {
    app.quit();
  }
});
