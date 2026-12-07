import { shellFetch } from "./request.js";

const state = {
  bootstrap: null,
  sidebar: [],
  feed: [],
  activeId: null,
  eventSource: null
};

const elements = {
  sidebarNav: document.querySelector("#sidebarNav"),
  slotCount: document.querySelector("#slotCount"),
  viewKicker: document.querySelector("#viewKicker"),
  viewTitle: document.querySelector("#viewTitle"),
  viewDescription: document.querySelector("#viewDescription"),
  headingActions: document.querySelector("#headingActions"),
  contentArea: document.querySelector("#contentArea"),
  feedList: document.querySelector("#feedList"),
  packageCount: document.querySelector("#packageCount"),
  capabilityCount: document.querySelector("#capabilityCount"),
  coreApi: document.querySelector("#coreApi"),
  snapshotHash: document.querySelector("#snapshotHash"),
  profileName: document.querySelector("#profileName"),
  profileId: document.querySelector("#profileId"),
  connectionState: document.querySelector("#connectionState"),
  connectionLabel: document.querySelector("#connectionLabel"),
  lastActivity: document.querySelector("#lastActivity"),
  clock: document.querySelector("#clock"),
  actionDialog: document.querySelector("#actionDialog"),
  actionForm: document.querySelector("#actionForm"),
  dialogTitle: document.querySelector("#dialogTitle"),
  dialogFields: document.querySelector("#dialogFields"),
  dialogSubmit: document.querySelector("#dialogSubmit"),
  formError: document.querySelector("#formError"),
  toast: document.querySelector("#toast")
};

function icon(name) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.classList.add("icon");
  const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
  use.setAttribute("href", `#icon-${name}`);
  svg.append(use);
  return svg;
}

async function requestJson(url, options) {
  const response = await shellFetch(url, options);
  const body = await response.json().catch(() => null);
  if (!response.ok) {
    const error = new Error(body?.message ?? `请求失败：${response.status}`);
    error.diagnostic = body;
    throw error;
  }
  return body;
}

function setConnection(status, label) {
  elements.connectionState.dataset.state = status;
  elements.connectionLabel.textContent = label;
}

function showToast(message) {
  elements.toast.textContent = message;
  elements.toast.classList.add("is-visible");
  clearTimeout(showToast.timer);
  showToast.timer = setTimeout(() => {
    elements.toast.classList.remove("is-visible");
  }, 2600);
}

/**
 * 工具返回值没有约定的展示位，这里按"能读出人话就读出来"降级：
 * 字符串直接用；对象取 text/message/title；都不是就回退固定文案。
 * 这样插件的输出在界面上至少有回显，而不是只有一句"操作已执行"。
 */
function describeToolResult(result) {
  const candidate =
    typeof result === "string"
      ? result
      : result && typeof result === "object"
        ? (result.text ?? result.message ?? result.title ?? "")
        : "";
  const text = String(candidate ?? "").replace(/\s+/g, " ").trim();
  if (!text) return "操作已执行";
  return text.length > 90 ? `${text.slice(0, 90)}…` : text;
}

function formatDate(value) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return new Intl.DateTimeFormat("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit"
  }).format(date);
}

function shortHash(value) {
  if (!value) return "—";
  return value.replace(/^sha256-/, "").slice(0, 20);
}

function markActivity(message) {
  elements.lastActivity.textContent = message;
}

function emptyState(title, text) {
  const wrapper = document.createElement("div");
  wrapper.className = "empty-state";
  const inner = document.createElement("div");
  const art = document.createElement("div");
  art.className = "empty-art";
  art.append(icon("grid"));
  const heading = document.createElement("h3");
  heading.textContent = title;
  const copy = document.createElement("p");
  copy.textContent = text;
  inner.append(art, heading, copy);
  wrapper.append(inner);
  return wrapper;
}

function errorState(title, message) {
  const wrapper = document.createElement("div");
  wrapper.className = "error-state";
  const heading = document.createElement("h3");
  heading.textContent = title;
  const copy = document.createElement("p");
  copy.textContent = message;
  wrapper.append(heading, copy);
  return wrapper;
}

function renderLoading() {
  elements.contentArea.replaceChildren();
  const stack = document.createElement("div");
  stack.className = "skeleton-stack";
  const title = document.createElement("div");
  title.className = "skeleton-line skeleton-title";
  stack.append(title);
  for (let index = 0; index < 3; index += 1) {
    const row = document.createElement("div");
    row.className = "skeleton-row";
    const dot = document.createElement("span");
    dot.className = "skeleton-dot";
    const line = document.createElement("span");
    line.className = `skeleton-line skeleton-copy${index === 1 ? " short" : ""}`;
    row.append(dot, line);
    stack.append(row);
  }
  elements.contentArea.append(stack);
}

function renderSidebar() {
  elements.sidebarNav.replaceChildren();
  elements.slotCount.textContent = String(state.sidebar.length);

  if (state.sidebar.length === 0) {
    const placeholder = document.createElement("div");
    placeholder.className = "feed-placeholder";
    placeholder.textContent = "当前 Profile 没有 UI 贡献。";
    elements.sidebarNav.append(placeholder);
    return;
  }

  state.sidebar.forEach((slot, index) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "slot-button";
    button.dataset.slotId = slot.contributionId;
    button.style.setProperty("--i", index);
    if (slot.contributionId === state.activeId) button.classList.add("is-active");

    const iconBox = document.createElement("span");
    iconBox.className = "slot-icon";
    // 插件声明的 icon 走白名单，未知值回落到网格图标，避免出现空图标
    const slotIcons = new Set(["note", "check", "feed", "grid"]);
    iconBox.append(icon(slotIcons.has(slot.icon) ? slot.icon : "grid"));

    const copy = document.createElement("span");
    copy.className = "slot-copy";
    const title = document.createElement("span");
    title.className = "slot-title";
    title.textContent = String(slot.title ?? "未命名视图");
    const source = document.createElement("span");
    source.className = "slot-source";
    source.textContent = String(slot.packageId ?? "");
    copy.append(title, source);

    const marker = document.createElement("span");
    marker.className = "slot-marker";
    button.append(iconBox, copy, marker);
    button.addEventListener("click", () => selectSlot(slot, index));
    elements.sidebarNav.append(button);
  });
}

function renderRecords(value, slot) {
  elements.contentArea.replaceChildren();
  const entries = Array.isArray(value) ? value : value == null ? [] : [value];
  if (entries.length === 0) {
    elements.contentArea.append(
      emptyState(
        String(slot.view?.emptyTitle ?? "暂无内容"),
        String(slot.view?.emptyText ?? "这个视图还没有返回任何数据。")
      )
    );
    return;
  }

  const list = document.createElement("div");
  list.className = "record-list";
  entries.forEach((entry, index) => {
    const row = document.createElement("article");
    row.className = "record-row";
    row.style.setProperty("--i", index);

    const badge = document.createElement("span");
    badge.className = "record-index";
    badge.textContent = String(index + 1).padStart(2, "0");

    const copy = document.createElement("div");
    copy.className = "record-copy";
    const heading = document.createElement("h3");
    heading.className = "record-title";
    const titleField = slot.view?.item?.title;
    const titleValue =
      titleField && entry && typeof entry === "object" ? entry[titleField] : entry;
    heading.textContent = String(titleValue ?? "未命名记录");
    const meta = document.createElement("p");
    meta.className = "record-meta";
    const metaField = slot.view?.item?.meta;
    const metaValue =
      metaField && entry && typeof entry === "object" ? entry[metaField] : "";
    meta.textContent =
      metaField === "createdAt"
        ? formatDate(metaValue)
        : metaValue === null || metaValue === undefined || metaValue === ""
          ? "无截止日"
          : String(metaValue);
    copy.append(heading, meta);

    // tag 字段由插件声明；未声明时保持原来的固定文案，不影响既有视图。
    const tagField = slot.view?.item?.tag;
    const tagValue =
      tagField && entry && typeof entry === "object" ? entry[tagField] : undefined;
    const tag = document.createElement("span");
    tag.className = "record-tag";
    if (tagValue === undefined) {
      tag.textContent = "已同步";
    } else {
      const labels = { open: "进行中", done: "已完成" };
      tag.textContent = labels[tagValue] ?? String(tagValue);
      tag.dataset.state = String(tagValue);
      if (tagValue === "done") row.classList.add("is-done");
    }

    row.append(badge, copy, tag);
    list.append(row);
  });
  elements.contentArea.append(list);
}

async function selectSlot(slot, index) {
  state.activeId = slot.contributionId;
  renderSidebar();
  elements.viewKicker.textContent = `视图 · ${String(slot.packageId ?? "")}`;
  elements.viewTitle.textContent = String(slot.title ?? "未命名视图");
  elements.viewDescription.textContent = String(
    slot.description ?? "由插件声明、参考宿主渲染的界面区域。"
  );
  elements.headingActions.replaceChildren();
  const action = Array.isArray(slot.actions) ? slot.actions[0] : null;
  if (action) {
    const button = document.createElement("button");
    button.className = "button button-primary";
    button.type = "button";
    button.append(icon("plus"));
    const label = document.createElement("span");
    label.textContent = String(action.label ?? "执行操作");
    button.append(label);
    button.addEventListener("click", () => openAction(slot, action));
    elements.headingActions.append(button);
  }

  renderLoading();
  try {
    const resourceId = slot.view?.resource;
    const resource = `capability/${resourceId}`;
    const data = await requestJson(
      `/api/resource?resourceId=${encodeURIComponent(resourceId)}&resource=${encodeURIComponent(resource)}`
    );
    renderRecords(data.value, slot);
    markActivity(`已读取 ${String(slot.title ?? "视图")}`);
  } catch (error) {
    elements.contentArea.replaceChildren(
      errorState("无法读取这个视图", error instanceof Error ? error.message : String(error))
    );
  }
}

let feedQueue = Promise.resolve();

function loadFeed() {
  feedQueue = feedQueue.catch(() => undefined).then(loadFeedNow);
  return feedQueue;
}

async function loadFeedNow() {
  elements.feedList.replaceChildren();
  if (state.feed.length === 0) {
    const placeholder = document.createElement("div");
    placeholder.className = "feed-placeholder";
    placeholder.textContent = "当前 Profile 没有活动源贡献。";
    elements.feedList.append(placeholder);
    return;
  }

  for (const slot of state.feed) {
    const group = document.createElement("section");
    group.className = "feed-group";
    const head = document.createElement("div");
    head.className = "feed-group-head";
    const title = document.createElement("h3");
    title.className = "feed-group-title";
    title.textContent = String(slot.title ?? "活动");
    head.append(title);

    // 活动源里的动作（如"生成简报"）需要可点，否则第三方插件在界面上只有展示没有入口
    const feedAction = Array.isArray(slot.actions) ? slot.actions[0] : null;
    if (feedAction) {
      const run = document.createElement("button");
      run.type = "button";
      run.className = "feed-group-action";
      run.textContent = String(feedAction.label ?? "执行");
      run.addEventListener("click", () => openAction(slot, feedAction));
      head.append(run);
    }
    group.append(head);

    try {
      const resourceId = slot.view?.resource;
      const resource = `capability/${resourceId}`;
      const data = await requestJson(
        `/api/resource?resourceId=${encodeURIComponent(resourceId)}&resource=${encodeURIComponent(resource)}`
      );
      const entries = Array.isArray(data.value) ? data.value.slice(-6).reverse() : [];
      if (entries.length === 0) {
        const empty = document.createElement("div");
        empty.className = "feed-placeholder";
        empty.textContent = String(slot.view?.emptyText ?? "暂无活动。");
        group.append(empty);
      } else {
        entries.forEach((entry) => {
          const item = document.createElement("article");
          item.className = "feed-item";
          const bullet = document.createElement("span");
          bullet.className = "feed-bullet";
          const copy = document.createElement("div");
          const heading = document.createElement("p");
          heading.className = "feed-title";
          heading.textContent = String(entry?.title ?? "事件");
          const meta = document.createElement("p");
          meta.className = "feed-meta";
          // 活动源也支持 item.meta 映射；没声明时回落到事件/记录 id
          const feedMetaField = slot.view?.item?.meta;
          const feedMetaValue =
            feedMetaField && entry && typeof entry === "object"
              ? entry[feedMetaField]
              : (entry?.eventId ?? entry?.id ?? "");
          meta.textContent =
            feedMetaValue === null || feedMetaValue === undefined
              ? ""
              : String(feedMetaValue);
          copy.append(heading, meta);
          item.append(bullet, copy);
          group.append(item);
        });
      }
    } catch (error) {
      const failure = document.createElement("div");
      failure.className = "feed-placeholder";
      failure.textContent = error instanceof Error ? error.message : "活动源加载失败";
      group.append(failure);
    }
    elements.feedList.append(group);
  }
}

function openAction(slot, action) {
  elements.dialogTitle.textContent = String(action.label ?? "执行操作");
  elements.formError.textContent = "";
  elements.dialogFields.replaceChildren();

  const fields = Array.isArray(action.fields) ? action.fields : [];
  fields.forEach((field) => {
    const block = document.createElement("div");
    block.className = "field-block";
    const label = document.createElement("label");
    label.textContent = String(field.label ?? field.name);
    label.htmlFor = `field-${field.name}`;
    const input = document.createElement("input");
    input.id = `field-${field.name}`;
    input.name = String(field.name);
    input.type = String(field.type ?? "text");
    input.required = Boolean(field.required);
    input.autocomplete = "off";
    input.placeholder = String(field.placeholder ?? "");
    block.append(label, input);
    if (field.help) {
      const help = document.createElement("span");
      help.className = "field-help";
      help.textContent = String(field.help);
      block.append(help);
    }
    elements.dialogFields.append(block);
  });

  elements.dialogSubmit.onclick = async () => {
    const formData = new FormData(elements.actionForm);
    const input = Object.fromEntries(formData.entries());
    const missing = fields.find((field) => field.required && !String(input[field.name] ?? "").trim());
    if (missing) {
      elements.formError.textContent = `请填写${missing.label ?? missing.name}`;
      return;
    }
    elements.dialogSubmit.disabled = true;
    elements.formError.textContent = "";
    try {
      const body = await requestJson("/api/tool", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ toolId: action.tool, input })
      });
      elements.actionDialog.close();
      showToast(describeToolResult(body?.result));
      await loadFeed();
      if (state.activeId === slot.contributionId) {
        await selectSlot(slot, 0);
      }
    } catch (error) {
      elements.formError.textContent = error instanceof Error ? error.message : "执行失败";
    } finally {
      elements.dialogSubmit.disabled = false;
    }
  };

  elements.actionDialog.showModal();
  const firstInput = elements.dialogFields.querySelector("input");
  firstInput?.focus();
}

function setupLiveEvents() {
  if (state.eventSource) state.eventSource.close();
  const source = new EventSource("/api/events");
  state.eventSource = source;

  source.addEventListener("open", () => {
    setConnection("online", "本地核心在线");
  });

  source.addEventListener("plugin-event", (event) => {
    try {
      const payload = JSON.parse(event.data);
      markActivity(`${payload.topic} · #${payload.sequence}`);
      showToast(`新事件：${payload.topic}`);
      loadFeed();
      const active = state.sidebar.find((slot) => slot.contributionId === state.activeId);
      if (active) {
        const resource = `capability/${active.view?.resource}`;
        requestJson(
          `/api/resource?resourceId=${encodeURIComponent(active.view?.resource)}&resource=${encodeURIComponent(resource)}`
        )
          .then((data) => renderRecords(data.value, active))
          .catch(() => undefined);
      }
    } catch {
      markActivity("收到无法解析的事件");
    }
  });

  source.addEventListener("error", () => {
    setConnection("offline", "重连本地核心");
  });
}

function updateRuntimeStats() {
  const packages = state.bootstrap?.packages ?? [];
  const capabilities = state.bootstrap?.capabilities ?? [];
  elements.packageCount.textContent = String(packages.length);
  elements.capabilityCount.textContent = String(capabilities.length);
  elements.coreApi.textContent = String(state.bootstrap?.product?.coreApi ?? "1.0");
}

async function boot() {
  try {
    renderLoading();
    const data = await requestJson("/api/bootstrap");
    state.bootstrap = data;
    state.sidebar = Array.isArray(data.slots?.sidebar) ? data.slots.sidebar : [];
    state.feed = Array.isArray(data.slots?.feed) ? data.slots.feed : [];
    elements.profileName.textContent = String(data.profileName ?? "demo-notes");
    elements.profileId.textContent = String(data.profileName ?? "demo-notes");
    elements.snapshotHash.textContent = shortHash(data.snapshotHash);
    updateRuntimeStats();
    setConnection("online", "本地核心在线");
    renderSidebar();
    await loadFeed();
    if (state.sidebar.length > 0) {
      await selectSlot(state.sidebar[0], 0);
    } else {
      elements.contentArea.replaceChildren(
        emptyState("没有可渲染的视图", "安装带 UI Slot 贡献的插件后，视图会自动出现在这里。")
      );
    }
    setupLiveEvents();
  } catch (error) {
    setConnection("offline", "核心连接失败");
    elements.contentArea.replaceChildren(
      errorState("无法启动参考宿主", error instanceof Error ? error.message : String(error))
    );
  }
}

setInterval(() => {
  elements.clock.textContent = new Intl.DateTimeFormat("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false
  }).format(new Date());
}, 1000);

boot();
