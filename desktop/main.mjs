import { app, BrowserWindow, dialog, ipcMain, shell } from "electron";
import { appendFileSync, existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "..");

const screenshotArg = process.argv.indexOf("--capture");
const screenshotPath = screenshotArg >= 0 ? process.argv[screenshotArg + 1] : null;
const screenArg = process.argv.find((item) => item.startsWith("--screen="));
const initialScreen = screenArg ? screenArg.slice("--screen=".length) : null;
const debugEnabled = process.argv.includes("--debug") || screenshotArg >= 0;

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
app.on("will-quit", () => debugLog("will-quit"));

if (screenshotPath) app.commandLine.appendSwitch("disable-gpu");
app.setName("MEMA");
// 中文应用名会生成中文 userData 路径，Windows 上曾出现进程锁/缓存拒绝访问；
// 固定使用仓库内 ASCII 目录，窗口标题仍显示“MEMA 安装程序”。
app.setPath("userData", join(repoRoot, ".mema-desktop"));

let mainWindow = null;
let setupService = null;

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
    return (await getSetupService()).install(
      { root, mode, protocols },
      { onProgress: (stage) => event.sender.send("setup:progress", stage) }
    );
  });

  ipcMain.handle("app:quit", () => app.quit());

  ipcMain.handle("setup:uninstall", async () => (await getSetupService()).uninstallApp());

  ipcMain.handle("dialog:chooseFolder", async (_event, defaultPath) => {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: "选择 MEMA 安装位置",
      defaultPath: typeof defaultPath === "string" && defaultPath ? defaultPath : undefined,
      properties: ["openDirectory", "createDirectory"]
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
    width: 980,
    height: 700,
    minWidth: 880,
    minHeight: 640,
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
      setTimeout(async () => {
        try {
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
