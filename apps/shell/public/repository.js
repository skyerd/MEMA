/**
 * 能力仓库工作台（只读）。
 * 数据来自 /api/repository 的启动期快照；页面不发起安装、授权或撤销，
 * 因为变更必须走 Host Admin 通道（见 docs/M7_LAUNCHER_TASKS.md W3）。
 */

const state = {
  index: null,
  filter: "all",
  query: "",
  selectedId: null,
  visible: []
};

const CHANNEL_LABEL = {
  declarative: "声明式",
  "legacy-local": "受信任本地",
  provider: "远程 Provider",
  unknown: "未声明渠道"
};

const CHANNEL_NOTE = {
  declarative: "包内无任意代码，由宿主白名单解释器执行；副作用仍经权限代理。",
  "legacy-local": "可执行任意 JS，只在受信任开发/示例路径使用，不构成沙箱。",
  provider: "功能由外部服务提供，需要指定网络来源；本地包不承担其行为。",
  unknown: "未声明执行渠道，不能按声明式或受信任本地任一方宣传。"
};

const KIND_LABEL = {
  spec: "规范包",
  runtime: "运行时",
  plugin: "插件",
  adapter: "适配器",
  shell: "宿主",
  workload: "工作负载"
};

const STATUS_LABEL = {
  active: "已激活",
  installed: "已安装",
  available: "可安装"
};

const $ = (id) => document.getElementById(id);

function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null) continue;
    if (key === "class") node.className = value;
    else if (key === "text") node.textContent = value;
    else if (key === "dataset") Object.assign(node.dataset, value);
    else if (key === "style") node.setAttribute("style", value);
    else node.setAttribute(key, value);
  }
  for (const child of [].concat(children)) {
    if (child === null || child === undefined) continue;
    node.append(typeof child === "string" ? document.createTextNode(child) : child);
  }
  return node;
}

function icon(id, cls = "icon") {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("class", cls);
  svg.setAttribute("aria-hidden", "true");
  const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
  use.setAttribute("href", `#${id}`);
  svg.append(use);
  return svg;
}

function key(pkg) {
  return `${pkg.id}@${pkg.version}`;
}

function matches(pkg, query) {
  if (!query) return true;
  const haystack = [
    pkg.id,
    pkg.displayName,
    pkg.description,
    pkg.publisher,
    KIND_LABEL[pkg.kind] ?? pkg.kind,
    CHANNEL_LABEL[pkg.executionChannel] ?? "",
    ...pkg.permissions.map((permission) => `${permission.action} ${permission.resource}`)
  ]
    .join(" ")
    .toLowerCase();
  return haystack.includes(query);
}

function passesFilter(pkg) {
  if (state.filter === "all") return true;
  if (state.filter.startsWith("kind:")) return pkg.kind === state.filter.slice(5);
  if (state.filter === "status:active") return pkg.status === "active";
  if (state.filter === "trust:unsigned") return pkg.trust.level === "none";
  return true;
}

function computeVisible() {
  const query = state.query.trim().toLowerCase();
  state.visible = (state.index?.packages ?? []).filter(
    (pkg) => passesFilter(pkg) && matches(pkg, query)
  );
  if (state.visible.length === 0) {
    state.selectedId = null;
  } else if (!state.visible.some((pkg) => key(pkg) === state.selectedId)) {
    state.selectedId = key(state.visible[0]);
  }
}

function renderFilters() {
  const packages = state.index?.packages ?? [];
  const counts = {
    all: packages.length,
    "kind:spec": packages.filter((pkg) => pkg.kind === "spec").length,
    "kind:runtime": packages.filter((pkg) => pkg.kind === "runtime").length,
    "kind:plugin": packages.filter((pkg) => pkg.kind === "plugin").length,
    "status:active": packages.filter((pkg) => pkg.status === "active").length,
    "trust:unsigned": packages.filter((pkg) => pkg.trust.level === "none").length
  };
  const items = [
    ["all", "全部"],
    ["kind:spec", "规范包"],
    ["kind:runtime", "运行时"],
    ["kind:plugin", "插件"],
    ["status:active", "已激活"],
    ["trust:unsigned", "未签名"]
  ];

  const list = $("filterList");
  list.replaceChildren(
    ...items.map(([value, label]) => {
      const button = el("button", {
        class: "filter",
        type: "button",
        role: "tab",
        "aria-selected": String(state.filter === value),
        dataset: { filter: value }
      }, [
        el("span", { text: label }),
        el("span", { class: "filter-count", text: String(counts[value] ?? 0) })
      ]);
      button.addEventListener("click", () => {
        state.filter = value;
        renderFilters();
        computeVisible();
        renderList();
        renderDetail();
        $("packageList").focus();
      });
      const li = el("li", {}, [button]);
      return li;
    })
  );

  const sources = $("sourceList");
  const catalogs = state.index?.sources.catalogs ?? [];
  sources.replaceChildren(
    ...(catalogs.length === 0
      ? [el("li", { text: "—" })]
      : catalogs.map((file) => el("li", { text: file })))
  );
}

function statusTags(pkg) {
  const tags = [];
  // 只有插件才存在"执行渠道"；规范包/运行时若强行标注会被误读成风险。
  if (pkg.kind === "plugin") {
    tags.push(
      el("span", {
        class: "tag",
        dataset: { tone: pkg.executionChannel === "declarative" ? "good" : "warn" },
        text: CHANNEL_LABEL[pkg.executionChannel] ?? "未声明渠道"
      })
    );
  }
  tags.push(el("span", { class: "tag", dataset: { tone: "plain" }, text: KIND_LABEL[pkg.kind] ?? pkg.kind }));
  if (pkg.status === "active") {
    tags.push(el("span", { class: "tag", dataset: { tone: "good" }, text: "已激活" }));
  }
  tags.push(
    el("span", {
      class: "tag",
      dataset: { tone: pkg.trust.level === "publisher" ? "good" : "plain" },
      text: pkg.trust.level === "publisher" ? "已签名" : "未签名"
    })
  );
  return tags;
}

function renderList() {
  const list = $("packageList");
  const title = $("listTitle");
  const count = $("listCount");

  const scopeLabel =
    state.filter === "all"
      ? "全部包"
      : state.filter.startsWith("kind:")
        ? (KIND_LABEL[state.filter.slice(5)] ?? state.filter.slice(5))
        : state.filter === "status:active"
          ? "已激活"
          : "未签名";
  title.textContent = scopeLabel;
  count.textContent = `${state.visible.length} / ${state.index?.packages.length ?? 0}`;

  if (state.visible.length === 0) {
    list.replaceChildren(
      el("li", {
        class: "list-empty",
        text: state.index && state.index.packages.length > 0
          ? "没有匹配的包。清除搜索或切换分类。"
          : "仓库为空：本次启动没有加载到 Catalog。"
      })
    );
    list.setAttribute("aria-activedescendant", "");
    return;
  }

  list.replaceChildren(
    ...state.visible.map((pkg, index) => {
      const selected = key(pkg) === state.selectedId;
      const item = el("li", {
        class: "package-item",
        id: `pkg-${index}`,
        role: "option",
        "aria-selected": String(selected),
        tabindex: "-1"
      }, [
        el("div", { class: "package-top" }, [
          el("span", { class: "package-name", text: pkg.displayName }),
          el("span", { class: "package-version", text: `v${pkg.version}` })
        ]),
        el("span", { class: "package-desc", text: pkg.description || pkg.id }),
        el("div", { class: "package-tags" }, statusTags(pkg))
      ]);
      item.addEventListener("click", () => select(key(pkg)));
      return item;
    })
  );

  const activeIndex = state.visible.findIndex((pkg) => key(pkg) === state.selectedId);
  list.setAttribute("aria-activedescendant", activeIndex >= 0 ? `pkg-${activeIndex}` : "");
}

function factRow(label, value) {
  return [el("dt", { text: label }), el("dd", {}, [typeof value === "string" ? document.createTextNode(value) : value])];
}

function channelCallout(pkg) {
  if (pkg.kind !== "plugin") {
    return el("div", { class: "callout", dataset: { tone: "neutral" } }, [
      icon("i-package"),
      el("span", {
        text: `${KIND_LABEL[pkg.kind] ?? pkg.kind}不包含可执行入口：只声明权限、事件、扩展点或运行环境，由宿主按协议解释。`
      })
    ]);
  }
  if (pkg.executionChannel === "declarative") {
    return el("div", { class: "callout", dataset: { tone: "neutral" } }, [
      icon("i-shield"),
      el("span", { text: CHANNEL_NOTE.declarative })
    ]);
  }
  return el("div", { class: "callout" }, [
    icon("i-alert"),
    el("span", { text: CHANNEL_NOTE[pkg.executionChannel] ?? CHANNEL_NOTE.unknown })
  ]);
}

function renderDetail() {
  const pane = $("detailPane");
  const pkg = state.visible.find((item) => key(item) === state.selectedId);
  if (!pkg) {
    pane.replaceChildren(
      el("div", { class: "detail-empty" }, [
        el("p", {
          text: state.index && state.index.packages.length > 0
            ? "选择一个包查看权限、依赖与信任状态。"
            : "没有可展示的包。"
        })
      ])
    );
    return;
  }

  const trustText = pkg.trust.level === "publisher"
    ? `已签名 · publisher${pkg.trust.keyId ? ` · ${pkg.trust.keyId.slice(0, 22)}…` : ""}`
    : "未签名（本地示例）";

  const permissions = pkg.permissions.length === 0
    ? el("p", { class: "detail-desc", text: "未声明权限。" })
    : el("table", { class: "perm-table" }, [
        el("thead", {}, [
          el("tr", {}, [
            el("th", { text: "动作" }),
            el("th", { text: "资源范围" })
          ])
        ]),
        el("tbody", {}, pkg.permissions.map((permission) =>
          el("tr", {}, [
            el("td", {}, [el("span", { class: "perm-action", text: permission.action })]),
            el("td", {}, [
              el("span", { class: "perm-resource", text: permission.resource }),
              permission.reason ? el("span", { class: "perm-reason", text: permission.reason }) : null
            ])
          ])
        ))
      ]);

  const deps = pkg.dependencies.length === 0
    ? el("p", { class: "detail-desc", text: "无依赖。" })
    : el("ul", { class: "dep-list" }, pkg.dependencies.map((dependency) =>
        el("li", {}, [
          el("span", { text: dependency.id }),
          el("span", { class: dependency.optional ? "dep-optional" : "", text: dependency.version }),
          dependency.optional ? el("span", { class: "dep-optional", text: "可选" }) : null
        ])
      ));

  const actionsNote = state.index.capabilities.reason;

  pane.replaceChildren(
    el("div", { class: "detail-head" }, [
      el("div", { class: "detail-title-row" }, [
        el("h2", { class: "detail-name", text: pkg.displayName }),
        el("span", { class: "detail-version", text: `v${pkg.version}` })
      ]),
      el("p", { class: "detail-id", text: pkg.id }),
      pkg.description ? el("p", { class: "detail-desc", text: pkg.description }) : null,
      el("div", { class: "detail-tags package-tags" }, statusTags(pkg))
    ]),

    el("div", { class: "section" }, [
      el("h3", { class: "section-title", text: "执行与信任" }),
      channelCallout(pkg),
      el("dl", { class: "facts", style: "margin-top:12px" }, [
        ...factRow("发布者", pkg.publisher),
        ...factRow("类型", KIND_LABEL[pkg.kind] ?? pkg.kind),
        ...factRow("签名", trustText),
        ...factRow("状态", STATUS_LABEL[pkg.status] ?? pkg.status),
        ...factRow("来源", pkg.sourceCatalogs.join("，"))
      ])
    ]),

    el("div", { class: "section" }, [
      el("h3", { class: "section-title", text: `权限（${pkg.permissions.length}）` }),
      permissions
    ]),

    el("div", { class: "section" }, [
      el("h3", { class: "section-title", text: `依赖（${pkg.dependencies.length}）` }),
      deps
    ]),

    el("div", { class: "section" }, [
      el("h3", { class: "section-title", text: "制品" }),
      el("dl", { class: "facts" }, [
        ...factRow("摘要", pkg.trust.artifactDigest
          ? el("span", { class: "mono", text: pkg.trust.artifactDigest })
          : el("span", { text: "—" })),
        ...factRow("大小", pkg.trust.artifactSizeBytes
          ? `${(pkg.trust.artifactSizeBytes / 1024).toFixed(1)} KiB`
          : "—"),
        ...factRow("发布文件", pkg.trust.releaseFile ?? "—")
      ])
    ]),

    el("div", { class: "actions" }, [
      el("button", {
        class: "btn btn-primary",
        type: "button",
        disabled: "disabled",
        "aria-disabled": "true",
        title: actionsNote,
        text: "安装并激活"
      }),
      el("button", {
        class: "btn",
        type: "button",
        disabled: "disabled",
        "aria-disabled": "true",
        title: actionsNote,
        text: "仅安装，不启用"
      }),
      el("p", { class: "actions-note", text: actionsNote })
    ])
  );
}

function select(id) {
  state.selectedId = id;
  renderList();
  renderDetail();
}

function move(delta) {
  if (state.visible.length === 0) return;
  const current = state.visible.findIndex((pkg) => key(pkg) === state.selectedId);
  const next = Math.min(Math.max(current + delta, 0), state.visible.length - 1);
  select(key(state.visible[next]));
  const node = document.getElementById(`pkg-${next}`);
  node?.scrollIntoView({ block: "nearest" });
}

function bindKeyboard() {
  const search = $("search");
  const list = $("packageList");

  document.addEventListener("keydown", (event) => {
    const tag = document.activeElement?.tagName;
    if (event.key === "/" && tag !== "INPUT") {
      event.preventDefault();
      search.focus();
      search.select();
    }
  });

  search.addEventListener("input", () => {
    state.query = search.value;
    computeVisible();
    renderList();
    renderDetail();
  });

  search.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      search.value = "";
      state.query = "";
      computeVisible();
      renderList();
      renderDetail();
      return;
    }
    if (event.key === "ArrowDown" || event.key === "Enter") {
      event.preventDefault();
      list.focus();
      move(event.key === "Enter" ? 0 : 1);
    }
  });

  list.addEventListener("keydown", (event) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      move(1);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      move(-1);
    } else if (event.key === "Home") {
      event.preventDefault();
      if (state.visible.length > 0) select(key(state.visible[0]));
    } else if (event.key === "End") {
      event.preventDefault();
      if (state.visible.length > 0) select(key(state.visible[state.visible.length - 1]));
    } else if (event.key === "Enter") {
      event.preventDefault();
      document.querySelector(".detail-pane")?.scrollTo({ top: 0, behavior: "smooth" });
    } else if (event.key === "Escape") {
      event.preventDefault();
      search.focus();
      search.select();
    }
  });
}

function renderStatus(index) {
  const parts = [
    `${index.summary.total} 个包`,
    `${index.summary.active} 已激活`,
    `${index.summary.declarative} 声明式`,
    `${index.summary.legacyLocal} 受信任本地`,
    `${index.summary.unsigned} 未签名`
  ];
  $("coreLabel").textContent = `本地核心 · ${index.summary.active} 已激活`;
  document.querySelector("#coreState .dot")?.setAttribute("data-state", "ready");
  $("statusBoundary").textContent = `只读视图 · ${parts.join(" · ")}`;
  $("statusSnapshot").textContent = `快照 ${index.generatedAt}`;

  if (index.conflicts.length > 0) {
    $("statusSnapshot").textContent += ` · ${index.conflicts.length} 处重复条目已保留首个`;
  }
}

function renderUnavailable(reason) {
  document.querySelector("#coreState .dot")?.setAttribute("data-state", "error");
  $("coreLabel").textContent = "仓库不可用";
  $("listCount").textContent = "0";
  $("packageList").replaceChildren(el("li", { class: "list-empty", text: reason }));
  $("detailPane").replaceChildren(
    el("div", { class: "detail-empty" }, [el("p", { text: reason })])
  );
  $("statusBoundary").textContent = "只读视图 · 未加载 Catalog";
}

async function boot() {
  bindKeyboard();
  try {
    const response = await fetch("/api/repository", { headers: { accept: "application/json" } });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const payload = await response.json();
    if (!payload.available) {
      renderUnavailable(payload.reason ?? "仓库不可用");
      return;
    }
    state.index = payload.index;
    computeVisible();
    renderFilters();
    renderList();
    renderDetail();
    renderStatus(payload.index);
  } catch (error) {
    renderUnavailable(`无法读取仓库快照：${error instanceof Error ? error.message : String(error)}`);
  }
}

boot();
