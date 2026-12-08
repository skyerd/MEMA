import { app, BrowserWindow, dialog, ipcMain, shell } from "electron";
import { spawn } from "node:child_process";
import { appendFileSync, existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "..");

const screenshotArg = process.argv.indexOf("--capture");
const screenshotPath = screenshotArg >= 0 ? process.argv[screenshotArg + 1] : null;
const screenArg = process.argv.find((item) => item.startsWith("--screen="));
const initialScreen = screenArg ? screenArg.slice("--screen=".length) : null;
const debugEnabled = process.argv.includes("--debug-ui") || screenshotArg >= 0;

function writeLog(message) {
  try {
    appendFileSync(join(repoRoot, "electron-main.log"), `${new Date().toISOString()} ${message}\n`);
  } catch {
    // 日志失败不影响启动。
  }
}

function debugLog(message) {
  if (debugEnabled) writeLog(message);
}

process.on("uncaughtException", (error) => {
  writeLog(`uncaughtException ${error instanceof Error ? error.stack : String(error)}`);
});
process.on("unhandledRejection", (error) => {
  writeLog(`unhandledRejection ${error instanceof Error ? error.stack : String(error)}`);
});
debugLog(`boot argv=${process.argv.join(" ")}`);

app.on("child-process-gone", (_event, details) => {
  debugLog(`child-process-gone ${JSON.stringify(details)}`);
});
app.on("render-process-gone", (_event, _contents, details) => {
  debugLog(`render-process-gone ${JSON.stringify(details)}`);
});
app.on("will-quit", () => {
  debugLog("will-quit");
  stopWorkbench();
});

if (screenshotPath) app.commandLine.appendSwitch("disable-gpu");
app.setName("MEMA");
// 中文应用名会生成中文 userData 路径，Windows 上曾出现进程锁/缓存拒绝访问；
// 固定使用仓库内 ASCII 目录，窗口标题仍显示“MEMA 安装程序”。
app.setPath("userData", join(repoRoot, ".mema-desktop"));

let mainWindow = null;
let setupService = null;
let workbenchWindow = null;
let workbenchProcess = null;

async function getSetupService() {
  if (setupService) return setupService;
  const modulePath = join(repoRoot, "dist", "apps", "cli", "src", "setup-service.js");
  if (!existsSync(modulePath)) {
    throw new Error("未找到构建产物。请先在仓库根目录执行 npm run build。");
  }
  const { SetupService } = await import(pathToFileURL(modulePath).href);
  setupService = new SetupService({ sourceRoot: repoRoot });
  return setupService;
}

function getFreePort() {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => (port ? resolvePort(port) : reject(new Error("无法分配端口"))));
    });
  });
}

async function waitForHttp(url, child, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child && child.exitCode !== null) throw new Error("进程提前退出");
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(1500) });
      if (response.ok) return;
    } catch {
      // 服务尚未就绪。
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 300));
  }
  throw new Error("等待服务就绪超时");
}

function stopWorkbench() {
  if (workbenchProcess) {
    try {
      workbenchProcess.kill();
    } catch {
      // 进程可能已退出。
    }
    workbenchProcess = null;
  }
}

function closeWorkbench() {
  if (workbenchWindow && !workbenchWindow.isDestroyed()) workbenchWindow.destroy();
  workbenchWindow = null;
  stopWorkbench();
}

async function launchInstalled(root) {
  if (typeof root !== "string" || root.length === 0) throw new Error("安装路径无效");
  if (!existsSync(join(root, ".mema", "install.json"))) {
    throw new Error("该目录不是 MEMA 安装目录");
  }
  if (workbenchWindow && !workbenchWindow.isDestroyed()) {
    workbenchWindow.focus();
    return { url: workbenchWindow.memaUrl ?? "" };
  }

  const cliPath = join(repoRoot, "dist", "apps", "cli", "src", "cli.js");
  if (!existsSync(cliPath)) throw new Error("未找到构建产物，请先运行 npm run build");

  const port = await getFreePort();
  const catalogPath = join(repoRoot, "examples", "catalog.local.json");
  const profilePath = join(repoRoot, "examples", "profiles", "starter.profile.json");
  if (!existsSync(catalogPath) || !existsSync(profilePath)) {
    throw new Error("未找到示例 Catalog/Profile，无法启动参考工作台");
  }
  const child = spawn(
    process.env.MEMA_NODE || "node",
    [
      cliPath,
      "shell",
      "--catalog",
      catalogPath,
      "--profile",
      profilePath,
      "--data",
      join(root, "data"),
      "--port",
      String(port)
    ],
    {
      cwd: repoRoot,
      env: { ...process.env, MEMA_CONTRACTS: join(repoRoot, "contracts", "v1") },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    }
  );
  workbenchProcess = child;
  let stderr = "";
  child.stderr?.on("data", (chunk) => {
    stderr = `${stderr}${chunk.toString()}`.slice(-4000);
  });
  child.on("exit", () => {
    if (workbenchProcess === child) workbenchProcess = null;
  });

  const url = `http://127.0.0.1:${port}/`;
  try {
    await waitForHttp(`${url}api/bootstrap`, child);
  } catch (error) {
    stopWorkbench();
    throw new Error(`工作台启动失败：${stderr || (error instanceof Error ? error.message : String(error))}`);
  }

  workbenchWindow = new BrowserWindow({
    width: 1200,
    height: 820,
    minWidth: 880,
    minHeight: 600,
    title: "MEMA 工作台",
    backgroundColor: "#0f1115",
    autoHideMenuBar: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });
  workbenchWindow.memaUrl = url;
  workbenchWindow.removeMenu();
  workbenchWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  workbenchWindow.on("closed", () => {
    workbenchWindow = null;
    stopWorkbench();
  });
  await workbenchWindow.loadURL(url);
  return { url };
}

function registerIpc() {
  ipcMain.handle("setup:describe", async () => (await getSetupService()).describe());

  ipcMain.handle("setup:probe", async (_event, target) => {
    if (typeof target !== "string") throw new Error("安装路径无效");
    return (await getSetupService()).probe(target);
  });

  ipcMain.handle("setup:install", async (event, request) => {
    if (!request || typeof request !== "object") throw new Error("安装请求无效");
    const root = typeof request.root === "string" ? request.root : "";
    const mode = request.mode === "developer" ? "developer" : "user";
    const protocols = Array.isArray(request.protocols)
      ? request.protocols.filter((item) => typeof item === "string")
      : [];
    const plugins = Array.isArray(request.plugins)
      ? request.plugins.filter((item) => typeof item === "string")
      : undefined;
    closeWorkbench();
    return (await getSetupService()).install(
      { root, mode, protocols, ...(plugins !== undefined ? { plugins } : {}) },
      { onProgress: (stage) => event.sender.send("setup:progress", stage) }
    );
  });

  ipcMain.handle("app:quit", () => app.quit());

  ipcMain.handle("setup:uninstall", async (_event, request) => {
    closeWorkbench();
    const keepData = Boolean(request && typeof request === "object" && request.keepData === true);
    return (await getSetupService()).uninstallApp({ keepData });
  });

  ipcMain.handle("app:open-installed", async (_event, root) => launchInstalled(root));

  ipcMain.handle("dialog:chooseFolder", async (_event, defaultPath) => {
    let startPath;
    if (typeof defaultPath === "string" && defaultPath) {
      let current = defaultPath;
      while (!existsSync(current)) {
        const parent = dirname(current);
        if (parent === current) break;
        current = parent;
      }
      startPath = existsSync(current) ? current : undefined;
    }
    const result = await dialog.showOpenDialog(mainWindow, {
      title: "选择 MEMA 安装位置",
      defaultPath: startPath,
      properties: ["openDirectory", "createDirectory", "promptToCreate"]
    });
    return result.canceled ? null : result.filePaths[0];
  });

  ipcMain.handle("shell:openPath", async (_event, target) => {
    if (typeof target !== "string" || target.length === 0) throw new Error("路径无效");
    const message = await shell.openPath(target);
    if (message) throw new Error(message);
  });

  ipcMain.handle("app:info", async () => ({
    version: app.getVersion(),
    repoRoot,
    license: await readFile(join(repoRoot, "LICENSE"), "utf8").catch(() => "")
  }));
}

function createWindow() {
  debugLog("create-window");
  mainWindow = new BrowserWindow({
    width: 1040,
    height: 760,
    minWidth: 900,
    minHeight: 680,
    title: "MEMA 安装程序",
    backgroundColor: "#0f1115",
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });

  mainWindow.removeMenu();
  mainWindow.once("ready-to-show", () => {
    if (!screenshotPath) mainWindow.show();
  });
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  mainWindow.webContents.on("will-navigate", (event) => event.preventDefault());

  mainWindow.loadFile(join(__dirname, "renderer", "index.html"), {
    query: initialScreen ? { screen: initialScreen } : {}
  });

  if (screenshotPath) {
    mainWindow.webContents.once("did-finish-load", () => {
      mainWindow.showInactive();
      setTimeout(async () => {
        try {
          if (process.argv.includes("--dump-ui")) {
            const dump = await mainWindow.webContents.executeJavaScript(`(() => {
              const modal = document.getElementById("modal");
              const box = modal ? modal.querySelector(".modal") : null;
              return JSON.stringify({
                modalHidden: modal ? modal.hidden : null,
                modalRect: modal ? modal.getBoundingClientRect().toJSON() : null,
                boxRect: box ? box.getBoundingClientRect().toJSON() : null,
                title: document.getElementById("modal-title")?.textContent ?? null,
                text: document.getElementById("modal-text")?.textContent ?? null,
                boxDisplay: box ? getComputedStyle(box).display : null,
                boxVisibility: box ? getComputedStyle(box).visibility : null,
                boxBackground: box ? getComputedStyle(box).backgroundColor : null
              });
            })()`);
            console.log(`dom=${dump}`);
          }
          const image = await mainWindow.webContents.capturePage();
          const target = resolve(repoRoot, screenshotPath);
          await mkdir(dirname(target), { recursive: true });
          await writeFile(target, image.toPNG());
          console.log(`screenshot=${target}`);
        } catch (error) {
          console.error(`screenshot failed: ${error instanceof Error ? error.message : String(error)}`);
          process.exitCode = 1;
        } finally {
          app.quit();
        }
      }, 1200);
    });
  }
}

if (!app.requestSingleInstanceLock()) {
  debugLog("single-instance-lock-denied");
  app.quit();
} else {
  debugLog("single-instance-lock-acquired");
  app.on("second-instance", () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(() => {
    debugLog("app-ready");
    registerIpc();
    createWindow();
    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  }).catch((error) => {
    debugLog(`when-ready-failed ${error instanceof Error ? error.stack : String(error)}`);
  });

  app.on("window-all-closed", () => {
    debugLog("window-all-closed");
    if (process.platform !== "darwin") app.quit();
  });
}
