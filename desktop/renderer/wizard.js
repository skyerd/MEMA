const api = window.mema;

const STEPS = ["welcome", "license", "location", "mode", "components", "review", "progress", "done"];
const STEP_TITLES = {
  welcome: "概览",
  license: "许可协议",
  location: "安装位置",
  mode: "安装类型",
  components: "组件",
  review: "确认安装",
  progress: "正在安装",
  done: "安装完成"
};
const STAGES = ["校验安装位置", "创建工作区", "安装声明式插件", "复制协议文件", "写入安装清单"];

const state = {
  info: null,
  data: null,
  root: "",
  mode: "user",
  protocols: new Set(),
  plugins: new Set(),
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

function currentApp() {
  return state.data && state.data.state ? state.data.state.app : null;
}

function formatTime(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  const pad = (number) => String(number).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function middleEllipsis(value, max = 56) {
  const text = String(value ?? "");
  if (text.length <= max) return text;
  const keepEnd = Math.ceil((max - 1) / 2);
  const keepStart = max - 1 - keepEnd;
  return `${text.slice(0, keepStart)}…${text.slice(-keepEnd)}`;
}

let alertTimer = null;

function setAlert(title, message, tone = "error") {
  $("alert-title").textContent = title;
  $("alert-text").textContent = message;
  $("alert").className = tone === "success" ? "alert success" : "alert";
  $("alert").hidden = false;
  $("alert").scrollIntoView({ block: "nearest", behavior: "smooth" });
  clearTimeout(alertTimer);
  if (tone === "success") {
    alertTimer = setTimeout(() => {
      $("alert").hidden = true;
    }, 3500);
  }
}

function clearAlert() {
  $("alert").hidden = true;
}

function setTopbarStatus() {
  const installed = Boolean(currentApp());
  const status = $("topbar-status");
  status.textContent = installed ? "已安装" : "未安装";
  status.classList.toggle("installed", installed);
}

function showScreen(name) {
  if (!STEPS.includes(name)) name = "welcome";
  state.screen = name;
  for (const section of document.querySelectorAll(".screen")) {
    section.hidden = section.dataset.screen !== name;
  }
  const index = STEPS.indexOf(name);
  for (const item of document.querySelectorAll(".step")) {
    const itemIndex = STEPS.indexOf(item.dataset.step);
    item.classList.toggle("active", itemIndex === index);
    item.classList.toggle("done", itemIndex >= 0 && itemIndex < index);
    item.classList.toggle("future", itemIndex > index);
  }
  $("topbar-title").textContent = STEP_TITLES[name] || "概览";
  setTopbarStatus();
  if (name === "welcome") renderWelcome();
  if (name === "review") renderReview();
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

function addPathRow(list, term, path) {
  addRow(list, term, middleEllipsis(path, 64));
  const dd = list.lastElementChild;
  if (dd) dd.title = path;
}

function addListRow(container, id, meta) {
  const row = document.createElement("div");
  row.className = "row";
  const code = document.createElement("code");
  code.textContent = id;
  const span = document.createElement("span");
  span.className = "row-meta";
  span.textContent = meta;
  row.append(code, span);
  container.append(row);
}

function installablePlugins() {
  return state.data.availablePlugins.filter((plugin) => plugin.declarative);
}

function renderWelcome() {
  const app = currentApp();
  $("welcome-new").hidden = Boolean(app);
  $("welcome-installed").hidden = !app;
  if (!app) return;
  renderInstalled(app);
}

function renderInstalled(app) {
  const installed = state.data.state;
  $("installed-version").textContent = `MEMA ${app.version}`;
  $("installed-root").textContent = middleEllipsis(app.root, 56);
  $("installed-root").title = app.root;
  $("stat-plugins").textContent = String(installed.plugins.length);
  $("stat-protocols").textContent = String(installed.protocols.length);
  $("stat-mode").textContent = app.mode === "developer" ? "开发者" : "使用者";
  $("stat-mode-note").textContent = app.mode === "developer" ? "含协议与 Schema" : "仅声明式插件";
  $("stat-time").textContent = formatTime(app.installedAt);
  $("stat-time").className = "text";

  $("installed-plugin-count").textContent = `${installed.plugins.length} 个`;
  const plugins = $("installed-plugins");
  plugins.replaceChildren();
  if (installed.plugins.length === 0) {
    const empty = document.createElement("p");
    empty.className = "empty";
    empty.textContent = "没有已安装的插件。";
    plugins.append(empty);
  } else {
    for (const plugin of installed.plugins) {
      addListRow(plugins, plugin.id, `v${plugin.version} · ${plugin.declarative ? "声明式" : "本地"}`);
    }
  }

  $("installed-protocol-count").textContent = `${installed.protocols.length} 个`;
  const protocols = $("installed-protocols");
  protocols.replaceChildren();
  if (installed.protocols.length === 0) {
    const empty = document.createElement("p");
    empty.className = "empty";
    empty.textContent = "未安装协议与 Schema。";
    protocols.append(empty);
  } else {
    for (const protocol of installed.protocols) {
      addListRow(protocols, protocol.id, protocol.name);
    }
  }
}

function renderProtocols() {
  const container = $("protocols");
  container.replaceChildren();
  state.protocols.clear();
  for (const protocol of state.data.protocols) {
    const label = document.createElement("label");
    label.className = "component";
    const input = document.createElement("input");
    input.type = "checkbox";
    input.value = protocol.id;
    input.checked = true;
    input.addEventListener("change", () => {
      if (input.checked) state.protocols.add(protocol.id);
      else state.protocols.delete(protocol.id);
      updateProtocolCount();
    });
    state.protocols.add(protocol.id);

    const text = document.createElement("div");
    text.className = "component-text";
    const name = document.createElement("strong");
    name.textContent = protocol.name;
    const summary = document.createElement("p");
    summary.textContent = protocol.summary;
    const code = document.createElement("code");
    code.textContent = protocol.id;
    text.append(name, summary, code);
    label.append(input, text);
    container.append(label);
  }
  updateProtocolCount();
}

function updateProtocolCount() {
  const total = state.data.protocols.length;
  $("protocol-count").textContent = `${state.protocols.size}/${total} 个`;
}

function renderPlugins() {
  const container = $("plugins");
  container.replaceChildren();
  state.plugins.clear();
  const plugins = installablePlugins();
  for (const plugin of plugins) {
    const label = document.createElement("label");
    label.className = "component";
    const input = document.createElement("input");
    input.type = "checkbox";
    input.value = plugin.id;
    input.checked = true;
    input.addEventListener("change", () => {
      if (input.checked) state.plugins.add(plugin.id);
      else state.plugins.delete(plugin.id);
      updatePluginCount();
    });
    state.plugins.add(plugin.id);

    const text = document.createElement("div");
    text.className = "component-text";
    const name = document.createElement("strong");
    name.textContent = plugin.displayName || plugin.id;
    const description = document.createElement("p");
    description.textContent = plugin.description || "声明式插件";
    const code = document.createElement("code");
    code.textContent = `${plugin.id} · v${plugin.version}`;
    text.append(name, description, code);
    label.append(input, text);
    container.append(label);
  }
  const skipped = state.data.availablePlugins.length - plugins.length;
  if (skipped > 0) {
    const note = document.createElement("p");
    note.className = "hint";
    note.textContent = `另有 ${skipped} 个非声明式插件不在此安装器范围内。`;
    container.append(note);
  }
  updatePluginCount();
}

function updatePluginCount() {
  const total = installablePlugins().length;
  $("plugin-count").textContent = `${state.plugins.size}/${total} 个`;
}

function setAllPlugins(checked) {
  for (const input of $("plugins").querySelectorAll("input[type=checkbox]")) {
    input.checked = checked;
    if (checked) state.plugins.add(input.value);
    else state.plugins.delete(input.value);
  }
  updatePluginCount();
}

function setAllProtocols(checked) {
  for (const input of $("protocols").querySelectorAll("input[type=checkbox]")) {
    input.checked = checked;
    if (checked) state.protocols.add(input.value);
    else state.protocols.delete(input.value);
  }
  updateProtocolCount();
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
    ? "选择运行组件和开发资源。运行组件写入 packages/，开发资源写入 protocols/。"
    : "选择要安装的运行组件。使用者模式不会写入协议与 Schema。";
}

function renderReview() {
  const summary = $("summary");
  summary.replaceChildren();
  addPathRow(summary, "安装位置", state.root);
  addRow(summary, "安装类型", state.mode === "developer" ? "开发者" : "使用者");
  const selectedPlugins = installablePlugins().filter((plugin) => state.plugins.has(plugin.id));
  addRow(
    summary,
    "运行组件",
    selectedPlugins.length === 0
      ? "不安装"
      : `${selectedPlugins.length} 个：${selectedPlugins
          .map((plugin) => plugin.displayName || plugin.id)
          .join("、")}`
  );
  const selectedProtocols =
    state.mode === "developer"
      ? state.data.protocols.filter((protocol) => state.protocols.has(protocol.id))
      : [];
  addRow(
    summary,
    "开发资源",
    state.mode === "developer"
      ? selectedProtocols.length === 0
        ? "不安装"
        : `${selectedProtocols.length} 个：${selectedProtocols
            .map((protocol) => protocol.name)
            .join("、")}`
      : "使用者模式不安装"
  );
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
  list.firstElementChild?.classList.add("active");
  $("bar-fill").style.width = "0%";
  $("progress-current").textContent = "准备写入…";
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
  $("progress-current").textContent = index + 1 < STAGES.length ? `已完成：${stage}` : "正在写入安装清单…";
}

function completeProgress() {
  for (const item of $("progress-list").children) {
    item.classList.remove("active");
    item.classList.add("done");
  }
  $("bar-fill").style.width = "100%";
  $("progress-current").textContent = "安装完成";
}

function renderDone(result) {
  const app = result.app;
  $("done-lead").textContent = `安装完成。工作区、插件与安装清单已经写入 ${app.root}。`;
  const summary = $("done-summary");
  summary.replaceChildren();
  addRow(summary, "版本", app.version);
  addPathRow(summary, "安装位置", app.root);
  addRow(summary, "运行组件", `${result.plugins.length} 个`);
  addRow(summary, "开发资源", `${result.protocols.length} 个`);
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
    $("root-notice").hidden = true;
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
      const installed = currentApp();
      const notice = $("root-notice");
      if (installed && result.path === installed.root) {
        notice.hidden = false;
        notice.textContent = "检测到已有安装：将覆盖程序文件，保留 data/。";
      } else {
        notice.hidden = true;
      }
    } else {
      status.className = "status error";
      status.textContent = result.reason || "路径不可用";
      $("root-notice").hidden = true;
    }
  } catch (error) {
    if (sequence !== probeSequence) return;
    status.className = "status error";
    status.textContent = cleanError(error);
    $("root-notice").hidden = true;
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
      plugins: [...state.plugins],
      protocols: state.mode === "developer" ? [...state.protocols] : []
    });
    state.result = result;
    completeProgress();
    await delay(420);
    renderDone(result);
    showScreen("done");
    state.data = await api.describe();
    setTopbarStatus();
  } catch (error) {
    setAlert("安装失败", cleanError(error));
    showScreen("review");
  } finally {
    api.offProgress();
    state.busy = false;
  }
}

function openUninstallModal(app) {
  return new Promise((resolve) => {
    $("modal-title").textContent = "卸载 MEMA";
    $("modal-text").textContent = `将从以下目录删除 MEMA 程序文件：\n${middleEllipsis(app.root, 60)}\n\n安装状态与插件视图会被移除。`;
    $("modal-text").title = app.root;
    $("modal-keep-wrap").hidden = false;
    $("modal-keep").checked = true;
    $("modal-confirm").textContent = "卸载";
    $("modal-confirm").className = "btn danger";
    $("modal").hidden = false;
    $("modal-confirm").focus();

    const finish = (value) => {
      $("modal").hidden = true;
      $("modal-cancel").removeEventListener("click", cancel);
      $("modal-confirm").removeEventListener("click", confirm);
      $("modal").removeEventListener("click", backdrop);
      document.removeEventListener("keydown", onKey);
      resolve(value);
    };
    const cancel = () => finish({ confirmed: false, keepData: true });
    const confirm = () => finish({ confirmed: true, keepData: $("modal-keep").checked });
    const backdrop = (event) => {
      if (event.target === $("modal")) cancel();
    };
    const onKey = (event) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === "Escape") cancel();
      if (event.key === "Enter") confirm();
    };
    $("modal-cancel").addEventListener("click", cancel);
    $("modal-confirm").addEventListener("click", confirm);
    $("modal").addEventListener("click", backdrop);
    document.addEventListener("keydown", onKey);
  });
}

async function uninstall() {
  const app = currentApp();
  if (!app) return;
  const choice = await openUninstallModal(app);
  if (!choice.confirmed) return;
  try {
    await api.uninstall({ keepData: choice.keepData });
    state.data = await api.describe();
    state.result = null;
    clearAlert();
    setAlert(
      "卸载完成",
      choice.keepData ? "MEMA 已卸载，data/ 已保留。" : "MEMA 已卸载，安装目录已删除。",
      "success"
    );
    showScreen("welcome");
  } catch (error) {
    setAlert("卸载失败", cleanError(error));
  }
}

async function repair() {
  const app = currentApp();
  if (!app) return;
  state.root = app.root;
  state.mode = app.mode;
  state.data = await api.describe();
  state.protocols = new Set((state.data.state.protocols || []).map((item) => item.id));
  state.plugins = new Set((state.data.state.plugins || []).map((item) => item.id));
  await install();
}

function beginReinstall() {
  const app = currentApp();
  if (!app) return;
  state.root = app.root;
  $("root").value = app.root;
  showScreen("location");
  void probe();
}

async function openInstalled() {
  const app = currentApp() || (state.result && state.result.app);
  if (!app) return;
  const button = state.screen === "done" ? $("btn-done-open") : $("btn-open-app");
  const original = button.textContent;
  button.disabled = true;
  button.textContent = "正在启动…";
  try {
    await api.openInstalled(app.root);
  } catch (error) {
    setAlert("无法打开 MEMA", cleanError(error));
  } finally {
    button.disabled = false;
    button.textContent = original;
  }
}

async function openFolder() {
  const app = currentApp() || (state.result && state.result.app);
  const target = app ? app.root : state.root;
  try {
    await api.openPath(target);
  } catch (error) {
    setAlert("无法打开目录", cleanError(error));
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
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === "Enter" && state.probe) showScreen("mode");
  });

  $("btn-default-root").addEventListener("click", () => {
    $("root").value = state.data.suggestedRoot;
    void probe();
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

  $("plugins-all").addEventListener("click", () => setAllPlugins(true));
  $("plugins-none").addEventListener("click", () => setAllPlugins(false));
  $("protocols-all").addEventListener("click", () => setAllProtocols(true));
  $("protocols-none").addEventListener("click", () => setAllProtocols(false));

  for (const button of document.querySelectorAll("[data-back]")) {
    button.addEventListener("click", () => showScreen(button.dataset.back));
  }

  $("btn-install").addEventListener("click", () => void install());
  $("btn-finish").addEventListener("click", () => api.quit());
  $("btn-repair").addEventListener("click", () => void repair());
  $("btn-reinstall").addEventListener("click", beginReinstall);
  $("btn-uninstall").addEventListener("click", () => void uninstall());
  $("btn-open-app").addEventListener("click", () => void openInstalled());
  $("btn-done-open").addEventListener("click", () => void openInstalled());
  $("btn-open-folder").addEventListener("click", () => void openFolder());
  $("btn-done-folder").addEventListener("click", () => void openFolder());
}

async function init() {
  bind();
  try {
    const [info, data] = await Promise.all([api.info(), api.describe()]);
    state.info = info;
    state.data = data;
    $("version").textContent = `v${info.version}`;
    $("license-text").textContent = info.license || "MIT License";
    $("suggested").textContent = `默认位置：${data.suggestedRoot}`;

    const existing = data.state && data.state.app ? data.state.app : null;
    state.root = existing ? existing.root : data.suggestedRoot;
    $("root").value = state.root;

    renderProtocols();
    renderPlugins();
    selectMode("user");

    const requested = new URLSearchParams(location.search).get("screen");
    if (requested === "uninstall" && existing) {
      showScreen("welcome");
      void openUninstallModal(existing);
      return;
    }
    if (requested && STEPS.includes(requested) && requested !== "progress" && requested !== "done") {
      if (requested === "location") await probe();
      if (requested === "components") updateComponents();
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
