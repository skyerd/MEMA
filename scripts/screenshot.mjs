/**
 * 文件名: screenshot.mjs
 * 描述: 重拍参考界面截图。运行前清空输出目录，只保留本次结果，避免旧图堆积。
 * 用法: npm run screenshot                 （默认输出到 ../artifacts/screenshots）
 *       npm run screenshot -- --out <dir>
 * 前置: 另开终端执行 npm run shell（http://127.0.0.1:4173）
 */

import { spawn } from "node:child_process";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, join, isAbsolute } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const root = dirname(import.meta.dirname);
const base = process.env.MEMA_BASE ?? "http://127.0.0.1:4173";
/** 可选：含 .iapkg / .release.json / truststore.json 的目录，用于拍插件导入两态。 */
const sampleDir = process.env.MEMA_SAMPLE_DIR ?? "";
const outIndex = process.argv.indexOf("--out");
const outArg = outIndex > -1 ? process.argv[outIndex + 1] : "";
const out = outArg
  ? isAbsolute(outArg) ? outArg : join(process.cwd(), outArg)
  : join(root, "..", "artifacts", "screenshots");

const PORT = 9333;
const PROFILE = join("/tmp", `mema-shot-${process.pid}`);
const INSTALL_ROOT = join("/tmp", `mema-shot-install-${process.pid}`);

const TASKS_RESET = `
        const call = async (toolId, input) => {
          const response = await fetch("/api/tool", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ toolId, input })
          });
          return await response.json();
        };
        const today = new Date().toISOString().slice(0, 10);
        const listUrl = "/api/resource?resourceId=" + encodeURIComponent("org.insertall.plugins.tasks.list") +
          "&resource=" + encodeURIComponent("capability/org.insertall.plugins.tasks.list");
        const existing = await (await fetch(listUrl)).json();
        for (const task of Array.isArray(existing.value) ? existing.value : []) {
          await call("org.insertall.plugins.tasks.remove", { id: task.id });
        }
        await call("org.insertall.plugins.tasks.create", { title: "整理契约 v1.1 变更说明", dueDate: today });
        const done = (await call("org.insertall.plugins.tasks.create", { title: "把任务能力接进示例插件" })).result;
        await call("org.insertall.plugins.tasks.create", { title: "复盘插件库幂等缺陷", dueDate: "2020-01-01" });
        await call("org.insertall.plugins.tasks.complete", { id: done.id });
`;

const shots = [];
const failures = [];

function ok(name, bytes) {
  shots.push({ name, bytes });
  console.log(`  ✓ ${name}  ${(bytes / 1024).toFixed(0)} KB`);
}

async function fetchJson(path, init) {
  const response = await fetch(`${base}${path}`, init);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`${path} → HTTP ${response.status}`);
  return data;
}

async function waitForEndpoint(url, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.ok) return await response.json();
    } catch {
      /* 还没起来 */
    }
    await sleep(200);
  }
  throw new Error(`等待 ${url} 超时`);
}

/** 极简 CDP 客户端：一条 WebSocket，一串递增 id。 */
function connect(wsUrl) {
  const socket = new WebSocket(wsUrl);
  const pending = new Map();
  const events = [];
  let nextId = 0;

  const ready = new Promise((resolve, reject) => {
    socket.addEventListener("open", () => resolve());
    socket.addEventListener("error", () => reject(new Error(`CDP 连接失败: ${wsUrl}`)));
  });

  socket.addEventListener("message", (event) => {
    const message = JSON.parse(event.data);
    if (message.id !== undefined) {
      const entry = pending.get(message.id);
      if (!entry) return;
      pending.delete(message.id);
      if (message.error) entry.reject(new Error(message.error.message));
      else entry.resolve(message.result);
      return;
    }
    events.push(message);
  });

  return {
    ready,
    events,
    send(method, params = {}) {
      const id = ++nextId;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        socket.send(JSON.stringify({ id, method, params }));
        setTimeout(() => {
          if (pending.delete(id)) reject(new Error(`CDP 超时: ${method}`));
        }, 30000);
      });
    },
    close() {
      try {
        socket.close();
      } catch {
        /* 已关闭 */
      }
    }
  };
}

async function newPage() {
  // 新版 Chrome 要求 PUT；老版本 GET 也能用，先 PUT 再兜底 GET。
  let response = await fetch(`http://127.0.0.1:${PORT}/json/new?about:blank`, { method: "PUT" });
  if (!response.ok) response = await fetch(`http://127.0.0.1:${PORT}/json/new?about:blank`);
  if (!response.ok) throw new Error(`新建页面失败: HTTP ${response.status}`);
  return await response.json();
}

async function evaluate(client, expression) {
  const result = await client.send("Runtime.evaluate", {
    expression,
    awaitPromise: true,
    returnByValue: true
  });
  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.text ?? "页面脚本执行失败");
  }
  return result.result ? result.result.value : undefined;
}

async function waitFor(client, expression, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await evaluate(client, expression)) return;
    await sleep(120);
  }
  throw new Error(`等待条件超时: ${expression}`);
}

/**
 * 构造"选择插件文件"的页面脚本。
 * 无头浏览器点不出系统文件框，这里用 DataTransfer 直接给 input 赋值并触发 change，
 * 走的是和真人选择完全相同的上传路径（读文件 → base64 → POST /api/plugins/prepare）。
 */
async function pluginPickerExpression(directory, install) {
  const names = (await readdir(directory)).sort();
  const files = [];
  for (const name of names) {
    const bytes = await readFile(join(directory, name));
    files.push({ name, data: bytes.toString("base64") });
  }
  return `(async () => {
    const files = ${JSON.stringify(files)};
    const dt = new DataTransfer();
    for (const f of files) {
      const bin = atob(f.data);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
      dt.items.add(new File([bytes], f.name));
    }
    const input = document.getElementById("plugin-files");
    input.files = dt.files;
    input.dispatchEvent(new Event("change"));
    if (!${install ? "true" : "false"}) return "preview";
    const until = async (fn, ms) => {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        if (fn()) return true;
        await new Promise((r) => setTimeout(r, 100));
      }
      return false;
    };
    await until(() => !document.getElementById("plugin-preview").hidden, 10000);
    document.getElementById("preview-install").click();
    await until(() => document.getElementById("plugin-preview").hidden, 20000);
    return "installed";
  })()`;
}

/**
 * 打开一页、执行可选交互、截图。
 * @param {{name:string, path:string, width?:number, height?:number, dark?:boolean, act?:string, wait?:string}} shot
 */
async function capture(browser, shot) {
  const width = shot.width ?? 1440;
  const height = shot.height ?? 900;
  const page = await newPage();
  const client = connect(page.webSocketDebuggerUrl);
  await client.ready;

  try {
    await client.send("Page.enable");
    await client.send("Runtime.enable");
    await client.send("Log.enable").catch(() => undefined);
    await client.send("Inspector.enable").catch(() => undefined);
    await client.send("Emulation.setDeviceMetricsOverride", {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: width < 500
    });
    await client.send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-color-scheme", value: shot.dark ? "dark" : "light" }]
    });
    await client.send("Page.navigate", { url: `${base}${shot.path}` });
    await sleep(700);

    if (shot.act) {
      await evaluate(client, shot.act);
      await sleep(600);
    }
    if (shot.wait) await waitFor(client, shot.wait);

    // 字体与过渡稳定后再截
    await evaluate(client, "document.fonts ? document.fonts.ready.then(() => true) : true");
    await sleep(250);

    const { data } = await client.send("Page.captureScreenshot", { format: "png" });
    const bytes = Buffer.from(data, "base64");
    await writeFile(join(out, shot.name), bytes);
    ok(shot.name, bytes.length);
  } catch (error) {
    const text = await evaluate(client, "document.body.innerText").catch(() => "");
    const trace = client.events
      .filter((event) =>
        ["Page.frameNavigated", "Inspector.targetCrashed", "Runtime.exceptionThrown", "Log.entryAdded"].includes(
          event.method
        )
      )
      .slice(-6)
      .map((event) => `${event.method}: ${JSON.stringify(event.params).slice(0, 200)}`)
      .join("\n      ");
    if (trace) console.error(`    [trace]\n      ${trace}`);
    failures.push(`${shot.name}: ${error.message}${text ? ` | 页面: ${text.replace(/\s+/g, " ").slice(0, 220)}` : ""}`);
    console.error(`  ✗ ${shot.name}  ${error.message}`);
  } finally {
    client.close();
    await fetch(`http://127.0.0.1:${PORT}/json/close/${page.id}`).catch(() => undefined);
  }
}

async function main() {
  console.log(`输出目录: ${out}`);
  console.log(`参考宿主: ${base}`);

  const state = await fetchJson("/api/setup");
  if (state.state && state.state.app) {
    throw new Error(
      `检测到已安装记录（${state.state.app.root}）。截图脚本只处理干净环境，` +
        "请先在安装管理页删除，或手动移走 ~/.mema/installations.json。"
    );
  }

  await mkdir(out, { recursive: true });
  for (const entry of await readdir(out)) {
    await rm(join(out, entry), { recursive: true, force: true });
  }
  console.log("已清空旧截图。");

  const chrome = spawn(
    "/usr/bin/chromium",
    [
      "--headless=new",
      `--remote-debugging-port=${PORT}`,
      `--user-data-dir=${PROFILE}`,
      "--no-sandbox",
      "--disable-gpu",
      "--hide-scrollbars",
      "--disable-dev-shm-usage",
      "--force-device-scale-factor=1",
      "about:blank"
    ],
    { stdio: "ignore" }
  );

  try {
    await waitForEndpoint(`http://127.0.0.1:${PORT}/json/version`);

    // 空状态必须在安装之前拍
    await capture(chrome, { name: "manage-empty.png", path: "/manage.html", wait: '!document.getElementById("empty").hidden' });

    await capture(chrome, { name: "setup-light.png", path: "/setup.html?fresh=1", wait: 'document.querySelector(".screen[data-screen=\\"mode\\"]") !== null' });
    await capture(chrome, { name: "setup-dark.png", path: "/setup.html?fresh=1", dark: true });
    await capture(chrome, { name: "setup-390px.png", path: "/setup.html?fresh=1", width: 390, height: 844 });
    await capture(chrome, {
      name: "setup-developer.png",
      path: "/setup.html?fresh=1",
      act: 'document.querySelector(\'[data-next="developer"]\').click()'
    });
    await capture(chrome, {
      name: "setup-done.png",
      path: "/setup.html?fresh=1",
      act:
        `document.getElementById("root").value = ${JSON.stringify(INSTALL_ROOT)};` +
        `document.querySelector('[data-next="developer"]').click();` +
        `setTimeout(() => {` +
        `  document.getElementById("root-dev").value = ${JSON.stringify(INSTALL_ROOT)};` +
        `  const btn = document.querySelector('[data-install="developer"]');` +
        `  if (btn) btn.click();` +
        `}, 250);`,
      wait: 'document.querySelector(\'.screen[data-screen="done"]\').hidden === false'
    });

    await capture(chrome, { name: "manage-light.png", path: "/manage.html", wait: '!document.getElementById("installed").hidden' });
    await capture(chrome, { name: "manage-dark.png", path: "/manage.html", dark: true });

    // 插件导入两态需要示例包：MEMA_SAMPLE_DIR 指向含 .iapkg/.release.json/truststore.json 的目录。
    if (sampleDir) {
      await capture(chrome, {
        name: "manage-import.png",
        path: "/manage.html",
        act: await pluginPickerExpression(sampleDir, false),
        wait: '!document.getElementById("plugin-preview").hidden'
      });
      await capture(chrome, {
        name: "manage-installed.png",
        path: "/manage.html",
        act: await pluginPickerExpression(sampleDir, true),
        wait: 'document.querySelectorAll("#plugin-list .row").length > 0 && document.getElementById("plugin-preview").hidden'
      });
    } else {
      console.log("未设置 MEMA_SAMPLE_DIR，跳过插件导入截图。");
    }

    await capture(chrome, { name: "workspace-light.png", path: "/" });
    await capture(chrome, {
      name: "workspace-tasks.png",
      path: "/",
      act: `(async () => {
        ${TASKS_RESET}
        document.querySelector('[data-slot-id="org.insertall.plugins.tasks/tasks"]').click();
      })()`,
      wait: 'document.querySelectorAll(".record-row").length >= 3 && document.querySelector(".record-tag[data-state=\\"done\\"]") !== null'
    });
    await capture(chrome, {
      name: "workspace-brief.png",
      path: "/",
      act: `(async () => {
        ${TASKS_RESET}
        // 先让上一步产生的任务事件冲刷完，避免事件提示盖住简报
        await new Promise((resolve) => setTimeout(resolve, 1800));
        const run = document.querySelector(".feed-group-action");
        if (run) run.click();
        await new Promise((resolve) => setTimeout(resolve, 400));
        const submit = document.getElementById("dialogSubmit");
        if (submit) submit.click();
      })()`,
      wait: 'document.getElementById("toast").classList.contains("is-visible")'
    });
    await capture(chrome, { name: "repository-light.png", path: "/repository.html" });
  } finally {
    chrome.kill("SIGTERM");
    await sleep(400);
    await rm(PROFILE, { recursive: true, force: true }).catch(() => undefined);

    // 收尾：卸载测试安装，恢复到干净状态
    await fetch(`${base}/api/setup/uninstall`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}"
    }).catch(() => undefined);
    await rm(INSTALL_ROOT, { recursive: true, force: true }).catch(() => undefined);
    await rm(join(process.env.HOME ?? "/root", ".mema"), { recursive: true, force: true }).catch(
      () => undefined
    );
  }

  const total = shots.reduce((sum, shot) => sum + shot.bytes, 0);
  console.log(`\n完成 ${shots.length} 张，合计 ${(total / 1024).toFixed(0)} KB，旧图已清除。`);
  if (failures.length > 0) {
    console.error(`失败 ${failures.length} 张:\n- ${failures.join("\n- ")}`);
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
