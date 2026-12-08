import { spawn } from "node:child_process";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import electronPath from "electron";

const appPath = dirname(fileURLToPath(import.meta.url));
const child = spawn(electronPath, [appPath, ...process.argv.slice(2)], {
  stdio: "inherit",
  windowsHide: false
});

child.on("error", (error) => {
  console.error(`无法启动 Electron：${error.message}`);
  process.exit(1);
});

child.on("exit", (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  else process.exit(code ?? 0);
});
