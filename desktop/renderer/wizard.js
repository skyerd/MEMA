const api = window.mema;

const STEPS = ["welcome", "license", "location", "mode", "components", "review", "progress", "done"];
const STAGES = ["校验安装位置", "创建工作区", "安装声明式插件", "复制协议文件", "写入安装清单"];

const state = {
  info: null,
  data: null,
  root: "",
  mode: "user",
  protocols: new Set(),
  screen: "welcome",
  probe: null,
  result: null,
  busy: false
};

const $ = (id) => document.getElementById(id);

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function cleanError(error) {
  const message = error && error.message ? error.message : String(error);
  return message
    .replace(/^Error invoking remote method '[^']+':\s*/, "")
    .replace(/^Error:\s*/, "");
}

function setAlert(title, message) {
  $("alert-title").textContent = title;
  $("alert-text").textContent = message;
  $("alert").hidden = false;
}

function clearAlert() {
  $("alert").hidden = true;
}

function showScreen(name) {
  if (!STEPS.includes(name)) name = "welcome";
  state.screen = name;
  for (const section of document.querySelectorAll(".screen")) {
    section.hidden = section.dataset.screen !== name;
  }
  const index = STEPS.indexOf(name);
  for (const item of document.querySelectorAll("#steps li")) {
    const itemIndex = STEPS.indexOf(item.dataset.step);
    item.classList.toggle("active", itemIndex === index);
    item.classList.toggle("done", itemIndex >= 0 && itemIndex < index);
    item.classList.toggle("future", itemIndex > index);
  }
  const focusable = document.querySelector(`.screen[data-screen="${name}"] .btn:not(:disabled)`);
  if (focusable) focusable.focus({ preventScroll: true });
}

function addRow(list, term, value) {
  const dt = document.createElement("dt");
  dt.textContent = term;
  const dd = document.createElement("dd");
  dd.textContent = value;
  list.append(dt, dd);
}

function renderExisting(app) {
  $("existing").hidden = false;
  $("existing-version").textContent = `已安装 MEMA ${app.version}`;
  $("existing-root").textContent = app.root;
  $("btn-start").textContent = "重新安装";
}

function installablePlugins() {
  return state.data.availablePlugins.filter((plugin) => plugin.declarative);
}

function renderProtocols() {
  const container = $("protocols");
  container.replaceChildren();
  state.protocols.clear();
  for (const protocol of state.data.protocols) {
    const label = document.createElement("label");
    const input = document.createElement("input");
    input.type = "checkbox";
    input.value = protocol.id;
    input.checked = true;
    input.addEventListener("change", () => {
      if (input.checked) state.protocols.add(protocol.id);
      else state.protocols.delete(protocol.id);
    });
    state.protocols.add(protocol.id);

    const text = document.createElement("div");
    const name = document.createElement("strong");
    name.textContent = protocol.name;
    const summary = document.createElement("p");
    summary.textContent = protocol.summary;
    text.append(name, summary);
    label.append(input, text);
    container.append(label);
  }
}

function renderPlugins() {
  const list = $("plugins");
  list.replaceChildren();
  const installable = installablePlugins();
  $("plugin-count").textContent = `${installable.length} 个`;
  for (const plugin of installable) {
    const row = document.createElement("div");
    row.className = "plugin-row";
    const code = document.createElement("code");
    code.textContent = plugin.id;
    const meta = document.createElement("span");
    meta.textContent = `v${plugin.version} · 声明式`;
    row.append(code, meta);
    list.append(row);
  }
  const skipped = state.data.availablePlugins.length - installable.length;
  if (skipped > 0) {
    const note = document.createElement("p");
    note.className = "hint";
    note.textContent = `另有 ${skipped} 个非声明式插件不会由安装向导自动写入。`;
    list.append(note);
  }
}

function selectMode(mode) {
  state.mode = mode;
  for (const button of document.querySelectorAll("[data-mode]")) {
    button.classList.toggle("selected", button.dataset.mode === mode);
  }
  updateComponents();
}

function updateComponents() {
  const developer = state.mode === "developer";
  $("protocols-card").hidden = !developer;
  $("components-lead").textContent = developer
    ? "开发者模式会复制所选协议与 Schema；声明式插件始终安装。"
    : "使用者模式会安装以下声明式插件；协议与 Schema 仅在开发者模式提供。";
}

function renderReview() {
  const summary = $("summary");
  summary.replaceChildren();
  addRow(summary, "安装位置", state.root);
  addRow(summary, "安装类型", state.mode === "developer" ? "开发者" : "使用者");
  addRow(summary, "插件", `${installablePlugins().length} 个声明式插件`);
  const protocols = state.mode === "developer" ? [...state.protocols] : [];
  addRow(summary, "协议与 Schema", protocols.length > 0 ? protocols.join("、") : "不安装");
}

function resetProgress() {
  const list = $("progress-list");
  list.replaceChildren();
  for (const stage of STAGES) {
    const item = document.createElement("li");
    const circle = document.createElement("span");
    circle.className = "circle";
    const text = document.createElement("span");
    text.textContent = stage;
    item.append(circle, text);
    list.append(item);
  }
  $("progress-list").firstElementChild?.classList.add("active");
  $("bar-fill").style.width = "0%";
}

function advanceProgress(stage) {
  const index = STAGES.indexOf(stage);
  if (index < 0) return;
  const items = [...$("progress-list").children];
  items.forEach((item, itemIndex) => {
    item.classList.toggle("done", itemIndex <= index);
    item.classList.toggle("active", itemIndex === index + 1);
  });
  $("bar-fill").style.width = `${((index + 1) / STAGES.length) * 100}%`;
}

function completeProgress() {
  for (const item of $("progress-list").children) {
    item.classList.remove("active");
    item.classList.add("done");
  }
  $("bar-fill").style.width = "100%";
}

function renderDone(result) {
  const app = result.app;
  $("done-lead").textContent = `安装完成。工作区、插件与安装清单已经写入 ${app.root}。`;
  const summary = $("done-summary");
  summary.replaceChildren();
  addRow(summary, "版本", app.version);
  addRow(summary, "安装位置", app.root);
  addRow(summary, "插件", `${result.plugins.length} 个`);
  addRow(summary, "协议与 Schema", `${result.protocols.length} 个`);
}

let probeTimer = null;
let probeSequence = 0;

async function probe() {
  const sequence = ++probeSequence;
  const target = $("root").value.trim();
  const status = $("probe-status");
  state.probe = null;
  $("btn-location-next").disabled = true;

  if (!target) {
    status.className = "status error";
    status.textContent = "请输入安装路径";
    return;
  }

  status.className = "status";
  status.textContent = "正在检查路径…";
  try {
    const result = await api.probe(target);
    if (sequence !== probeSequence) return;
    if (result.ok) {
      state.root = result.path;
      state.probe = result;
      status.className = "status success";
      status.textContent = "路径可用";
      $("btn-location-next").disabled = false;
    } else {
      status.className = "status error";
      status.textContent = result.reason || "路径不可用";
    }
  } catch (error) {
    if (sequence !== probeSequence) return;
    status.className = "status error";
    status.textContent = cleanError(error);
  }
}

function scheduleProbe() {
  clearTimeout(probeTimer);
  probeTimer = setTimeout(() => void probe(), 380);
}

async function install() {
  if (state.busy) return;
  state.busy = true;
  clearAlert();
  resetProgress();
  showScreen("progress");
  api.onProgress((stage) => advanceProgress(stage));

  try {
    const result = await api.install({
      root: state.root,
      mode: state.mode,
      protocols: state.mode === "developer" ? [...state.protocols] : []
    });
    state.result = result;
    completeProgress();
    await delay(420);
    renderDone(result);
    showScreen("done");
  } catch (error) {
    setAlert("安装失败", cleanError(error));
    showScreen("review");
  } finally {
    api.offProgress();
    state.busy = false;
  }
}

async function uninstall() {
  const app = state.data && state.data.state ? state.data.state.app : null;
  if (!app) return;
  if (!window.confirm(`确定卸载 MEMA？\n\n将删除安装目录：\n${app.root}`)) return;
  try {
    await api.uninstall();
    location.reload();
  } catch (error) {
    setAlert("卸载失败", cleanError(error));
  }
}

function bind() {
  $("btn-start").addEventListener("click", () => {
    clearAlert();
    showScreen("license");
  });

  $("accept-license").addEventListener("change", (event) => {
    $("btn-license-next").disabled = !event.target.checked;
  });
  $("btn-license-next").addEventListener("click", () => showScreen("location"));

  $("btn-browse").addEventListener("click", async () => {
    try {
      const selected = await api.chooseFolder($("root").value.trim() || state.root);
      if (!selected) return;
      $("root").value = selected;
      await probe();
    } catch (error) {
      setAlert("无法选择目录", cleanError(error));
    }
  });

  $("root").addEventListener("input", scheduleProbe);
  $("root").addEventListener("keydown", (event) => {
    if (event.key === "Enter" && state.probe) showScreen("mode");
  });

  $("btn-location-next").addEventListener("click", () => {
    if (!state.probe) return;
    state.root = state.probe.path;
    showScreen("mode");
  });

  for (const button of document.querySelectorAll("[data-mode]")) {
    button.addEventListener("click", () => selectMode(button.dataset.mode));
  }

  $("btn-mode-next").addEventListener("click", () => {
    updateComponents();
    showScreen("components");
  });

  $("btn-components-next").addEventListener("click", () => {
    renderReview();
    showScreen("review");
  });

  for (const button of document.querySelectorAll("[data-back]")) {
    button.addEventListener("click", () => showScreen(button.dataset.back));
  }

  $("btn-install").addEventListener("click", () => void install());
  $("btn-repair").addEventListener("click", () => {
    const app = state.data.state.app;
    $("root").value = app.root;
    state.root = app.root;
    showScreen("location");
    void probe();
  });
  $("btn-uninstall").addEventListener("click", () => void uninstall());

  $("btn-open-folder").addEventListener("click", async () => {
    const target = state.result && state.result.app ? state.result.app.root : state.root;
    try {
      await api.openPath(target);
    } catch (error) {
      setAlert("无法打开目录", cleanError(error));
    }
  });

  $("btn-finish").addEventListener("click", () => api.quit());
}

async function init() {
  bind();
  try {
    const [info, data] = await Promise.all([api.info(), api.describe()]);
    state.info = info;
    state.data = data;
    $("version").textContent = `v${info.version}`;
    $("license-text").textContent = info.license || "MIT License";
    $("suggested").textContent = `建议安装到 ${data.suggestedRoot}`;

    const existing = data.state && data.state.app ? data.state.app : null;
    state.root = existing ? existing.root : data.suggestedRoot;
    $("root").value = state.root;

    renderProtocols();
    renderPlugins();
    selectMode("user");
    if (existing) renderExisting(existing);

    const requested = new URLSearchParams(location.search).get("screen");
    if (requested && STEPS.includes(requested) && requested !== "progress" && requested !== "done") {
      if (requested === "location") await probe();
      if (requested === "components") updateComponents();
      if (requested === "review") renderReview();
      showScreen(requested);
    } else {
      showScreen("welcome");
    }
  } catch (error) {
    setAlert("无法读取安装信息", cleanError(error));
    $("btn-start").disabled = true;
  }
}

void init();
