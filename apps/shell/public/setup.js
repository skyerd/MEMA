import { shellFetch } from "./request.js";

/**
 * 安装器：位置校验、模式选择、开发者内容选择、真实写入。
 * 所有落盘动作都在本机服务侧完成，页面只负责收集与展示。
 */

const state = {
  root: "",
  protocols: [],
  busy: false
};

const refs = {
  root: document.getElementById("root"),
  rootDev: document.getElementById("root-dev"),
  hintRoot: document.getElementById("hint-root"),
  hintRootDev: document.getElementById("hint-root-dev"),
  protocols: document.getElementById("protocols"),
  progressStep: document.getElementById("progress-step"),
  bar: document.querySelector(".bar"),
  barFill: document.getElementById("bar-fill"),
  donePath: document.getElementById("done-path"),
  version: document.getElementById("version")
};

async function api(path, body) {
  const response = await shellFetch(path, {
    method: body === undefined ? "GET" : "POST",
    headers: body === undefined ? { accept: "application/json" } : {
      accept: "application/json",
      "content-type": "application/json"
    },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = data && data.message ? data.message : `HTTP ${response.status}`;
    throw new Error(message);
  }
  return data;
}

function show(name) {
  for (const screen of document.querySelectorAll(".screen")) {
    screen.hidden = screen.dataset.screen !== name;
  }
  const focusable = document.querySelector(`.screen[data-screen="${name}"] .btn`);
  if (focusable && name !== "progress") focusable.focus({ preventScroll: true });
}

function setHint(node, message) {
  if (!node) return;
  if (!message) {
    node.hidden = true;
    node.textContent = "";
    return;
  }
  node.hidden = false;
  node.dataset.tone = "error";
  node.textContent = message;
}

function clearHint(node) {
  if (!node) return;
  node.hidden = true;
  node.removeAttribute("data-tone");
  node.textContent = "";
}

function inputFor(screen) {
  return screen === "developer" ? refs.rootDev : refs.root;
}

function hintFor(screen) {
  return screen === "developer" ? refs.hintRootDev : refs.hintRoot;
}

function currentScreen() {
  const visible = document.querySelector(".screen:not([hidden])");
  return visible ? visible.dataset.screen : "mode";
}

function setBusy(busy) {
  state.busy = busy;
  if (refs.bar) refs.bar.dataset.busy = busy ? "true" : "false";
  if (refs.barFill) refs.barFill.style.width = busy ? "" : "100%";
}

async function probe(screen) {
  const input = inputFor(screen);
  if (!input) return null;
  const target = input.value.trim();
  if (!target) {
    setHint(hintFor(screen), "请输入安装路径");
    return null;
  }
  try {
    const result = await api("/api/setup/probe", { path: target });
    if (!result.ok) {
      setHint(hintFor(screen), result.reason || "路径不可用");
      return null;
    }
    clearHint(hintFor(screen));
    return result.path;
  } catch (error) {
    setHint(hintFor(screen), error.message);
    return null;
  }
}

function renderProtocols() {
  if (!refs.protocols) return;
  refs.protocols.replaceChildren();
  for (const protocol of state.protocols) {
    const label = document.createElement("label");
    label.className = "option";

    const input = document.createElement("input");
    input.type = "checkbox";
    input.value = protocol.id;
    input.checked = true;

    const text = document.createElement("span");
    text.className = "option-text";

    const name = document.createElement("strong");
    name.textContent = protocol.name;

    const summary = document.createElement("span");
    summary.textContent = protocol.summary;

    text.append(name, summary);
    label.append(input, text);
    refs.protocols.append(label);
  }
}

function selectedProtocols() {
  if (!refs.protocols) return [];
  return [...refs.protocols.querySelectorAll("input:checked")].map((input) => input.value);
}

async function install(mode) {
  if (state.busy) return;
  const screen = mode === "developer" ? "developer" : "mode";
  const root = await probe(screen);
  if (!root) return;

  state.busy = true;
  show("progress");
  if (refs.progressStep) refs.progressStep.textContent = "正在写入文件";
  setBusy(true);

  try {
    const result = await api("/api/setup/install", {
      root,
      mode,
      protocols: mode === "developer" ? selectedProtocols() : []
    });
    setBusy(false);
    const plugins = Array.isArray(result.plugins) ? result.plugins.length : 0;
    const protocols = Array.isArray(result.protocols) ? result.protocols.length : 0;
    if (refs.donePath) {
      refs.donePath.textContent = `${root} · ${plugins} 个插件 · ${protocols} 个协议`;
    }
    show("done");
  } catch (error) {
    setBusy(false);
    show(screen);
    setHint(hintFor(screen), error.message);
  } finally {
    state.busy = false;
  }
}

function bind() {
  for (const button of document.querySelectorAll("[data-browse]")) {
    button.addEventListener("click", () => {
      const input = document.getElementById(button.dataset.browse);
      if (!input) return;
      input.focus();
      input.select();
    });
  }

  for (const button of document.querySelectorAll("[data-next]")) {
    button.addEventListener("click", () => {
      const target = button.dataset.next;
      const root = refs.root ? refs.root.value.trim() : "";
      if (refs.rootDev && root) refs.rootDev.value = root;
      show(target);
    });
  }

  for (const button of document.querySelectorAll("[data-back]")) {
    button.addEventListener("click", () => show(button.dataset.back));
  }

  for (const button of document.querySelectorAll("[data-install]")) {
    button.addEventListener("click", () => void install(button.dataset.install));
  }

  for (const input of [refs.root, refs.rootDev]) {
    if (!input) continue;
    let timer;
    input.addEventListener("input", () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        const screen = input === refs.rootDev ? "developer" : "mode";
        if (input.value.trim()) void probe(screen);
        else clearHint(hintFor(screen));
      }, 420);
    });
  }
}

async function start() {
  bind();
  try {
    const data = await api("/api/setup");
    // 已安装时入口直接进入管理页；?fresh=1 用于重新走一遍安装流程。
    if (data.state && data.state.app && !location.search.includes("fresh")) {
      location.replace("./manage.html");
      return;
    }
    state.root = data.state && data.state.app ? data.state.app.root : data.suggestedRoot;
    state.protocols = Array.isArray(data.protocols) ? data.protocols : [];
    if (data.version && refs.version) refs.version.textContent = data.version;
    for (const input of [refs.root, refs.rootDev]) {
      if (input) input.value = state.root;
    }
    renderProtocols();
  } catch {
    if (refs.root) refs.root.value = "";
    setHint(refs.hintRoot, "本地服务未运行，先执行 npm run shell");
  }
}

void start();
