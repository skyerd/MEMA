import { shellFetch } from "./request.js";

/**
 * 安装管理：读取本机安装状态，导入/移除插件，增删协议，删除应用。
 *
 * 插件导入是两步：先上传预检（验签 + 显示发布者与指纹），用户确认后才真正落盘。
 * 删除与移除都是破坏性操作，按钮上需要二次确认。
 */

const refs = {
  empty: document.getElementById("empty"),
  emptyText: document.querySelector("#empty .empty-text"),
  installed: document.getElementById("installed"),
  appRoot: document.getElementById("app-root"),
  pluginList: document.getElementById("plugin-list"),
  pluginCount: document.getElementById("plugin-count"),
  pluginPick: document.getElementById("plugin-pick"),
  pluginFiles: document.getElementById("plugin-files"),
  pluginPreview: document.getElementById("plugin-preview"),
  pluginNotice: document.getElementById("plugin-notice"),
  pluginPaths: document.getElementById("plugin-paths"),
  protocolSection: document.getElementById("protocol-section"),
  previewTitle: document.getElementById("preview-title"),
  previewPublisher: document.getElementById("preview-publisher"),
  previewKey: document.getElementById("preview-key"),
  previewSize: document.getElementById("preview-size"),
  previewPerms: document.getElementById("preview-perms"),
  previewNote: document.getElementById("preview-note"),
  previewInstall: document.getElementById("preview-install"),
  previewCancel: document.getElementById("preview-cancel"),
  protocolList: document.getElementById("protocol-list"),
  protocolCount: document.getElementById("protocol-count"),
  uninstall: document.getElementById("uninstall")
};

let catalog = [];
let library = { available: false, installed: [] };
let pending = null;
let confirming = false;
let confirmTimer;
let removingId = null;
let removeTimer;

async function api(path, body) {
  const response = await shellFetch(path, {
    method: body === undefined ? "GET" : "POST",
    headers:
      body === undefined
        ? { accept: "application/json" }
        : { accept: "application/json", "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data && data.message ? data.message : `HTTP ${response.status}`);
  }
  return data;
}

function row(name, meta) {
  const wrapper = document.createElement("div");
  wrapper.className = "row";

  const text = document.createElement("span");
  text.className = "row-text";

  const label = document.createElement("span");
  label.className = "row-name";
  label.textContent = name;

  const sub = document.createElement("span");
  sub.className = "row-meta";
  sub.textContent = meta;

  text.append(label, sub);
  wrapper.append(text);
  return wrapper;
}

function actionButton(label, onClick, variant) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = variant ? `btn btn-small ${variant}` : "btn btn-small";
  button.textContent = label;
  button.addEventListener("click", onClick);
  return button;
}

function renderEmpty(message) {
  refs.installed.hidden = true;
  refs.empty.hidden = false;
  if (refs.emptyText) refs.emptyText.textContent = message;
}

function formatSize(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 KB";
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function shortKey(keyId) {
  if (!keyId) return "未知";
  return `${keyId.slice(7, 15)}…${keyId.slice(-6)}`;
}

let noticeTimer;

function notify(message, isError) {
  if (!refs.pluginNotice) return;
  clearTimeout(noticeTimer);
  refs.pluginNotice.textContent = message;
  refs.pluginNotice.classList.toggle("is-error", Boolean(isError));
  refs.pluginNotice.hidden = message.length === 0;
  // 成功提示会遮住"这次操作已经结束"的事实，几秒后自动收起；错误保留给用户读完。
  if (message && !isError) {
    noticeTimer = setTimeout(() => {
      refs.pluginNotice.hidden = true;
      refs.pluginNotice.textContent = "";
    }, 3500);
  }
}

function render(data) {
  const app = data.state && data.state.app ? data.state.app : null;
  const libraryReady = Boolean(library && library.available);
  // 已安装模式（`shell --installed`）没有"装应用"这层状态，但插件库是好的。
  // 这时整页判空会让用户既看不到、也管不了已装插件——那正是他打开这一页的原因。
  if (!app && !libraryReady) {
    renderEmpty("尚未安装");
    return;
  }

  refs.empty.hidden = true;
  refs.installed.hidden = false;
  if (refs.appRoot) refs.appRoot.textContent = app ? app.root : library.rootDirectory || "";

  // 已安装模式只有插件库，没有"装应用/删应用/加协议"这些动作。
  // 藏掉它们，比留着点了报错好。
  const readOnlySetup = Boolean(data.readOnlySetup) || !app;
  if (refs.protocolSection) refs.protocolSection.hidden = readOnlySetup;
  if (refs.uninstall) refs.uninstall.hidden = readOnlySetup;

  const plugins = library.available && Array.isArray(library.installed) ? library.installed : [];
  if (refs.pluginCount) refs.pluginCount.textContent = `${plugins.length} 个`;
  if (refs.pluginList) {
    refs.pluginList.replaceChildren();
    if (plugins.length === 0) {
      const empty = document.createElement("p");
      empty.className = "row-meta";
      empty.textContent = "还没有导入插件";
      refs.pluginList.append(empty);
    }
    for (const plugin of plugins) {
      const meta = `${plugin.version} · ${plugin.publisher || "未知发布者"}${
        plugin.intact ? "" : " · 内容缺失，请重新导入"
      }`;
      const wrapper = row(plugin.displayName || plugin.id, meta);
      const armed = removingId === plugin.id;
      wrapper.append(
        actionButton(
          armed ? "确认移除" : "移除",
          () => {
            if (removingId === plugin.id) {
              void removePlugin(plugin.id);
              return;
            }
            removingId = plugin.id;
            clearTimeout(removeTimer);
            removeTimer = setTimeout(() => {
              removingId = null;
              render(data);
            }, 4000);
            render(data);
          },
          armed ? "btn-danger" : undefined
        )
      );
      const entry = document.createElement("article");
      entry.className = "plugin-entry";
      entry.append(wrapper);
      const details = document.createElement("details");
      details.className = "plugin-details";
      const summary = document.createElement("summary");
      summary.textContent = "详情";
      const content = document.createElement("dl");
      const fields = [
        ["插件 ID", plugin.id],
        ["说明", plugin.description || "无"],
        ["制品摘要", plugin.digest],
        ["签名密钥", plugin.keyId || "未知"],
        ["工具", plugin.tools.length > 0 ? plugin.tools.join("\n") : "无"],
        [
          "权限",
          plugin.permissions.length > 0
            ? plugin.permissions.map((item) => `${item.action} · ${item.resource}`).join("\n")
            : "未声明权限"
        ]
      ];
      for (const [label, value] of fields) {
        const dt = document.createElement("dt");
        dt.textContent = label;
        const dd = document.createElement("dd");
        dd.textContent = String(value);
        content.append(dt, dd);
      }
      details.append(summary, content);
      entry.append(details);
      refs.pluginList.append(entry);
    }
  }

  if (refs.pluginPaths) {
    const root = library.rootDirectory || app.root;
    refs.pluginPaths.textContent =
      `插件目录 ${root}/plugins\n` +
      `投放目录 ${root}/inbox　把包放这里后运行 mema plugin add`;
    refs.pluginPaths.hidden = false;
  }

  const installedIds = new Set(
    (Array.isArray(data.state.protocols) ? data.state.protocols : []).map((item) => item.id)
  );
  if (refs.protocolCount) {
    refs.protocolCount.textContent = `${installedIds.size} / ${catalog.length}`;
  }
  if (refs.protocolList) {
    refs.protocolList.replaceChildren();
    for (const protocol of catalog) {
      const installed = installedIds.has(protocol.id);
      const wrapper = row(protocol.name, installed ? protocol.id : protocol.summary);
      if (installed) {
        const meta = wrapper.querySelector(".row-meta");
        if (meta) meta.classList.add("is-id");
      }
      wrapper.append(
        actionButton(installed ? "删除" : "安装", () => {
          void mutateProtocol(protocol.id, installed ? "remove" : "add");
        })
      );
      refs.protocolList.append(wrapper);
    }
  }
}

// ------------------------------------------------------------------ 插件导入

async function toBase64(file) {
  const buffer = await file.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  let binary = "";
  const chunk = 0x8000;
  for (let index = 0; index < bytes.length; index += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(index, index + chunk));
  }
  return btoa(binary);
}

/**
 * 安装前把"它能碰什么"摆出来。
 *
 * 权限是用户点"安装"时唯一能判断的依据：仓库页（repository.html）早就有整张权限表，
 * 本地导入这条路之前只显示大小和工具数量，等于让用户盲签一份信任决定。
 * 这里只展示 action（如 tasks.read），resource 范围与 reason 放 title，
 * 避免一条长路径把整行撑开；格式与仓库页保持一致，两处可以对得上。
 */
function renderPermissions(permissions) {
  const box = refs.previewPerms;
  if (!box) return;
  box.replaceChildren();
  const list = Array.isArray(permissions) ? permissions : [];
  if (list.length === 0) {
    // "未声明权限"本身是信息：这个包不碰任何数据面，比空白更值得显示。
    box.textContent = "未声明权限";
    box.classList.add("is-muted");
    return;
  }
  box.classList.remove("is-muted");
  for (const permission of list) {
    const chip = document.createElement("span");
    chip.className = "perm-chip";
    chip.textContent = permission.action;
    const detail = [permission.resource, permission.reason].filter(Boolean).join(" · ");
    if (detail) chip.title = detail;
    box.append(chip);
  }
}

function hidePreview() {
  pending = null;
  if (refs.pluginPreview) refs.pluginPreview.hidden = true;
  if (refs.pluginFiles) refs.pluginFiles.value = "";
}

function showPreview(token, preview) {
  pending = { token, preview };
  if (refs.previewTitle) {
    refs.previewTitle.textContent = `${preview.displayName}  ${preview.version}`;
  }
  if (refs.previewPublisher) {
    refs.previewPublisher.textContent = preview.publisher || preview.id;
  }
  if (refs.previewKey) {
    refs.previewKey.textContent = `${shortKey(preview.keyId)} · ${
      preview.keyKnown ? "已信任" : "新信任"
    }`;
  }
  if (refs.previewSize) {
    refs.previewSize.textContent = `${formatSize(preview.sizeBytes)} · ${
      preview.tools.length
    } 个工具`;
  }
  renderPermissions(preview.permissions);
  if (refs.previewNote) {
    const notes = [];
    if (preview.replaces) notes.push(`将替换已安装的 ${preview.replaces}`);
    for (const warning of preview.warnings || []) notes.push(warning);
    refs.previewNote.textContent = notes.join(" ");
    refs.previewNote.hidden = notes.length === 0;
  }
  if (refs.pluginPreview) refs.pluginPreview.hidden = false;
  if (refs.pluginPreview) refs.pluginPreview.scrollIntoView({ block: "nearest" });
}

async function pickFiles() {
  notify("");
  if (refs.pluginFiles) refs.pluginFiles.click();
}

async function uploadFiles(fileList) {
  const files = [...fileList];
  if (files.length === 0) return;
  notify("正在校验…");
  try {
    const payload = [];
    for (const file of files) {
      payload.push({ name: file.name, data: await toBase64(file) });
    }
    const data = await api("/api/plugins/prepare", { files: payload });
    notify("");
    showPreview(data.token, data.preview);
  } catch (error) {
    hidePreview();
    notify(error.message, true);
  }
}

async function install() {
  if (!pending) return;
  if (refs.previewInstall) refs.previewInstall.disabled = true;
  notify("正在安装…");
  try {
    const result = await api("/api/plugins/import", { token: pending.token });
    const replaced = result.replacedVersion;
    hidePreview();
    await load();
    // 列表更新只说明"落盘成功"；运行中的宿主不会热加载插件，必须重启才真正生效，
    // 不说这句用户会以为装失败了。
    notify(replaced ? `已替换 ${replaced}，重启 MEMA 后生效` : "已安装，重启 MEMA 后生效");
  } catch (error) {
    notify(error.message, true);
  } finally {
    if (refs.previewInstall) refs.previewInstall.disabled = false;
  }
}

async function removePlugin(id) {
  removingId = null;
  clearTimeout(removeTimer);
  notify("正在移除…");
  try {
    await api("/api/plugins/remove", { id });
    await load();
    notify("已移除，重启 MEMA 后生效");
  } catch (error) {
    notify(error.message, true);
  }
}

// ------------------------------------------------------------------ 协议与应用

async function mutateProtocol(id, action) {
  try {
    await api("/api/setup/protocols", { action, id });
    await load();
  } catch (error) {
    renderEmpty(error.message);
  }
}

function resetConfirm() {
  confirming = false;
  clearTimeout(confirmTimer);
  if (refs.uninstall) {
    refs.uninstall.textContent = "删除 MEMA";
    refs.uninstall.classList.remove("btn-danger-armed");
  }
}

async function uninstall() {
  if (!confirming) {
    confirming = true;
    if (refs.uninstall) refs.uninstall.textContent = "确认删除";
    confirmTimer = setTimeout(resetConfirm, 4000);
    return;
  }
  resetConfirm();
  try {
    await api("/api/setup/uninstall", {});
    await load();
  } catch (error) {
    renderEmpty(error.message);
  }
}

async function load() {
  try {
    const [data, lib] = await Promise.all([
      api("/api/setup"),
      api("/api/plugins").catch(() => ({ available: false, installed: [] }))
    ]);
    catalog = Array.isArray(data.protocols) ? data.protocols : [];
    library = lib;
    render(data);
  } catch {
    renderEmpty("本地服务未运行，先执行 npm run shell");
  }
}

if (refs.uninstall) refs.uninstall.addEventListener("click", () => void uninstall());
if (refs.pluginPick) refs.pluginPick.addEventListener("click", () => void pickFiles());
if (refs.pluginFiles) {
  refs.pluginFiles.addEventListener("change", (event) => {
    void uploadFiles(event.target.files ?? []);
  });
}
if (refs.previewInstall) refs.previewInstall.addEventListener("click", () => void install());
if (refs.previewCancel) refs.previewCancel.addEventListener("click", () => {
  hidePreview();
  notify("");
});

void load();
