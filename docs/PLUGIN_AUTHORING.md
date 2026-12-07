# 插件开发指南（契约 v1）

面向外部作者。你只需要 `contracts/v1/` 和 `insertall` 命令，不需要改宿主代码。

## 1. 你能做什么

v1 只支持**声明式插件**：用 JSON 描述步骤，宿主解释执行。

| 可以 | 不可以 |
| --- | --- |
| 组合工具步骤（读资源、调工具、HTTP 请求、模板渲染、条件、循环） | 写 JS / TS / WASM / 原生模块 |
| 声明权限并调用宿主已有能力 | 自己开新权限或新扩展点 |
| 往 `feed` / `sidebar` 挂声明式卡片与表单 | 注入脚本、操作 DOM、读取任意文件 |
| 用模板生成文本 | 访问网络以外的系统能力（无 Provider 时） |

### 1.1 什么情况下你才需要改宿主

判断标准只有一条：**你要用的能力是否已经出现在 `contracts/v1/capabilities.json` 里。**

| 你的需求 | 谁来做 |
| --- | --- |
| 用已有能力组合出新工具（摘要、模板、检索、通知、卡片） | 你自己，不动宿主 |
| 调整步骤逻辑、输入输出、文案、UI 卡片结构 | 你自己，不动宿主 |
| 新增一个"读写文件 / 访问网络 / 调用系统命令"的能力 | 宿主先扩能力（属于改底层），再冻结进下一版契约 |
| 新增一个 UI 扩展点（不只是往 `feed`/`sidebar` 挂卡片） | 宿主先扩扩展点 |
| 需要执行 JS / WASM | v1 不支持，OS 沙箱落地前通道关闭（见 [`KNOWN_LIMITS.md`](KNOWN_LIMITS.md) L3） |

换句话说：**内容与组合由你决定，能力面由契约决定。** 这不是限制你的产能，而是保证你交付的包在任何一台 MEMA 上行为一致——不需要用户改代码，也不会因为宿主版本不同而失效。

### 1.2 宿主现在提供哪些领域（契约 v1.1）

| 领域 | 依赖包 | 权限 | 可用性 |
| --- | --- | --- | --- |
| 任务 | `org.insertall.plugins.tasks` | `tasks.read` / `tasks.write` | **宿主内置**（`stability: host`），开发配方与已安装模式都有 |
| 笔记 | `org.insertall.plugins.notes` | `notes.read` / `notes.write` | 示例（`stability: example`），仅开发配方；不要长期依赖 |
| 通知 | `org.insertall.plugins.notifier` | `notification.read` / `notification.write` | 示例（`stability: example`），仅开发配方；不要长期依赖 |

**长期依赖请只选 `stability: host` 的领域。** 示例插件随时可能被替换或移除，依赖它们的包会随之中断。

任务域是**持久化**的（落在宿主数据目录），所以你可以在它上面做周报、逾期提醒、优先级排序等插件，
数据不会因为宿主重启而消失。可用的工具与资源：

| 类型 | ID | 说明 |
| --- | --- | --- |
| tool | `org.insertall.plugins.tasks.create` | `{title, dueDate?}` → Task |
| tool | `org.insertall.plugins.tasks.complete` | `{id}` → Task，幂等 |
| tool | `org.insertall.plugins.tasks.reopen` | `{id}` → Task，幂等 |
| tool | `org.insertall.plugins.tasks.remove` | `{id}` → `{removed:true}` |
| resource | `org.insertall.plugins.tasks.list` | Task[]，未完成在前、按截止日升序 |
| resource | `org.insertall.plugins.tasks.summary` | `{date,total,open,done,overdue,dueToday}` |
| event | `org.insertall.plugins.tasks.task-created` / `.task-completed` | payload 为 `{task}` |

完整字段见 `contracts/v1/capabilities.json` 的 `domainCapabilities.dataShapes.Task`。

一个真实的最小例子（读任务统计 → 渲染简报 → 输出文本）在 `examples/plugins/declarative-brief/`，
它只有三个文件，没有一行代码：

```json
{
  "requires": [
    { "id": "org.insertall.runtime.declarative", "version": "^1.0.0" },
    { "id": "org.insertall.plugins.tasks", "version": "^1.0.0" },
    { "id": "org.insertall.spec.tasks", "version": "^1.0.0" }
  ],
  "permissions": [
    { "action": "tasks.read", "resource": "capability/**", "reason": "读取任务统计" }
  ]
}
```

## 2. 五分钟

```bash
insertall plugin new my-plugin --publisher org.example --display-name "我的插件"
cd my-plugin
insertall plugin test .        # 必须 ok
```

生成的结构：

```text
my-plugin/
├── manifest.json   身份、依赖、权限、能力声明、UI 贡献
├── plugin.json     每个工具的具体步骤
├── templates/      prompt.render 用的纯文本
└── .mema/          本地密钥（identity 命令生成，不要交付）
```

## 3. manifest.json 关键字段

| 字段 | 规则 |
| --- | --- |
| `id` | 必须以 `publisher.` 开头，全局唯一，永不复用 |
| `version` | SemVer；内容变了就升版本，同版本不同内容会被拒 |
| `coreApi` | 固定 `1.0`，不要写 `^` |
| `runtime.id` | 必须是 `org.insertall.runtime.declarative` |
| `entry` | `{ "module": "plugin.json", "format": "insertall-declarative-v1" }` |
| `requires` | 用到的包，`version` 写 SemVer 范围 |
| `permissions` | 只写真正用到的 action，多写会被判 excessive |
| `provides.tools[].permission` | 该工具执行时依赖的权限 action |
| `contributes` | UI 贡献，键名形如 `org.insertall.ui.feed@1` |

## 4. 步骤速查（plugin.json）

| kind | 必填字段 | 用途 |
| --- | --- | --- |
| `const` | `value` | 固定值 |
| `resource.read` | `resourceId`, `resource` | 读宿主资源 |
| `tool.invoke` | `toolId`, `input` | 调宿主或其他工具 |
| `http.request` | `origin`, `method`, `pathAndQuery` | 受限网络请求（需权限） |
| `transform` | `expression` | 纯计算 |
| `prompt.render` | `template`, `vars` | 模板渲染 |
| `if` | `when`, `then` | 条件分支 |
| `map` | `over`, `as`, `steps` | 有界循环 |

表达式算子（白名单）：`and or not coalesce eq ne lt le gt ge add subtract multiply divide modulo concat split trim lower upper length first last`，以及 `{ "var": "$steps.x" }`、`{ "op": "...", "args": [...] }`、`{ "object": {...} }`、`{ "array": [...] }`。字符串直接写成字面量。

### 4.1 动态 Resource

`resources.<id>.value` 用于字面量静态值；需要每次读取最新领域数据时，使用 `read` 计划。两者互斥。
下面示例读取宿主任务统计，Manifest 中对应 Resource 需要声明 `permission: "tasks.read"`，且 `manifest.permissions` 也要包含该权限：

```json
{
  "schema": { "type": "object" },
  "read": {
    "steps": [
      {
        "id": "summary",
        "kind": "resource.read",
        "resourceId": "org.insertall.plugins.tasks.summary",
        "resource": ""
      }
    ],
    "output": { "var": "$steps.summary" },
    "timeoutMs": 1000
  }
}
```

`read` 与 Tool 计划共用编译器、权限、预算、取消、撤销和 `planDigest`。首版只允许纯计算、模板和已声明的外部只读能力；
禁止写副作用、HTTP、本包 Tool/Resource 调用。Tool、Resource、Event 的完整 ID 不得跨类型复用。

## 5. 权限

v1.2 有八个 action：`core.invoke`、`event.subscribe`、`notes.read`、`notes.write`、`notification.read`、`notification.write`、`tasks.read`、`tasks.write`。
完整列表与风险等级见 `contracts/v1/capabilities.json` 的 `permissions`。

`core.invoke` 是纯计算 Tool 的调用门槛，不是插件自身读取数据的权限：Recipe 只能包含自身计算与模板渲染；
一旦出现外部 Tool、Resource、HTTP 或其他工具依赖，编译器返回 `DECLARATIVE_CORE_INVOCATION_NOT_PURE`。
因此纯计算骨架的 `provides.tools[].permission` 写 `core.invoke`，而 `manifest.permissions` 保持空数组，两者不再借用 `notes.read`。

- 声明了但没用到 → 编译期报 `DECLARATIVE_PERMISSION_EXCESSIVE`
- 用了但没声明 → `DECLARATIVE_PERMISSION_MISSING`
- 运行期未授权 → `DECLARATIVE_PERMISSION_DENIED`

**这三个错误码不只是给宿主看的，也是给最终用户看的。** 安装预览会把 `manifest.permissions`
逐条列出来（`tasks.read` 这样的 action，`resource` 与 `reason` 悬停可见）。你多声明一条，
用户在点"安装"之前就会看到一条多余的权限——这是最小权限原则唯一真正生效的地方，
不要为了让自测通过而把用不到的权限留在清单里。

## 6. UI 贡献

```json
"contributes": {
  "org.insertall.ui.feed@1": [
    {
      "id": "card",
      "priority": 50,
      "value": {
        "title": "标题",
        "view": { "kind": "text", "text": "内容" },
        "actions": [
          { "kind": "prompt-form", "id": "run", "label": "运行", "tool": "org.example.plugins.my.run", "fields": [] }
        ]
      }
    }
  ]
}
```

- `view.kind` 只支持 `text` 与 `resource-list`
- `actions` 只能指向本包声明的 Tool；`feed` 与 `sidebar` 都会把第一个 action 渲染成按钮
- `view.item` 支持 `title` / `meta` / `tag` 三个字段名映射；`tag` 为 `open` / `done` 时会显示中文状态
- 出现 `script` / DOM / `javascript:` 一律拒绝

**你的工具输出在哪里能看到？** 目前有两个位置：① 提示条（宿主会读取返回值里的 `text` / `message` / `title` 字段并显示）；
② 你自己声明的 `resource-list`。静态内容用 `resources.<id>.value`，每次读取都要重新计算的内容用只读 `read` 计划。
想让结果长期可见，就把数据写进宿主领域能力（如 `tasks`），再在自己的 `view.resource` 里读它——`examples/plugins/declarative-brief/` 演示了 Tool 读取任务数据的组合方式。

## 7. 自测

```bash
insertall plugin test .
```

会依次检查：Schema、coreApi、runtime、依赖可用性、Tool/Resource 声明一致性、权限是否在契约内、受限表达式能否编译。

输出 `"ok": true` 才算过。`planDigest` 是这次编译的稳定摘要，改了步骤就会变。

## 8. 打包与交付

```bash
insertall plugin identity .                       # 一次性，生成 .mema/ 三个文件
insertall plugin pack . --out my-plugin-0.1.0.iapkg
insertall plugin sign my-plugin-0.1.0.iapkg --key .mema/identity.json
```

交给宿主四个文件：

| 文件 | 说明 |
| --- | --- |
| `my-plugin-0.1.0.iapkg` | 包本体 |
| `my-plugin-0.1.0.release.json` | 摘要与签名 |
| `truststore.json` | 你的公钥（来自 `.mema/`） |
| `revocations.json` | 空撤销列表（来自 `.mema/`） |

宿主安装有两条等价路径，交付物完全相同：

**界面（推荐给最终用户）**：打开 `安装管理 → 插件 → 导入`，把上表四个文件一起选中。
界面会先验签，再把插件名、发布者、签名密钥、包大小与工具数量、以及**该插件声明的每一条权限**
显示出来，用户确认后才落盘。权限一项不是装饰：它是用户判断"这个插件能碰我什么数据"的唯一依据，
也是你的 manifest 写错时最早暴露的地方。

**命令行（推荐给自动化）**：

```bash
insertall plugin add my-plugin-0.1.0.iapkg --root ~/MEMA   # 同目录自动找 .release.json
insertall shell --installed ~/MEMA                         # 装完直接能看到并调用
```

想批量交付时，让用户把四个文件丢进 `~/MEMA/inbox/`，跑 `mema plugin add` 即可。
文件名前缀要对齐（`x.iapkg` + `x.release.json` + `x.truststore.json` + `x.revocations.json`），
不同发布者各带各的 truststore，不要指望一个目录级 truststore 验得了所有签名。

两条路径都走同一套验签 → CAS → Generation → 装配流程，都会在重启后保留。
安装确认产生的 Grant 绑定精确制品摘要，次数、期限和撤销状态持久化在安装根 `.mema/permissions.json`；
短期 Token 不落盘，重启不会重置已消耗次数，也不会隐式自动授权。授权文件损坏或写入失败时失败关闭。
界面导入的插件可以在同一页面逐个移除；移除只摘掉该插件，不影响其他插件。

**装到哪里、用户怎么自己找**：每个已装插件在 `<root>/plugins/<插件ID>/` 下有一个
`INFO.txt`，写清身份、工具、权限、数据目录与卸载命令。这个目录是**派生视图**，
删掉不会卸载插件（下次启动重建），真正的卸载只有 `plugin remove` 或界面「移除」。
完整布局见 [`docs/WORKSPACE_LAYOUT.md`](WORKSPACE_LAYOUT.md)。

## 9. 常见失败

| 现象 | 原因 |
| --- | --- |
| `DECLARATIVE_ARCHIVE_CODE_FORBIDDEN` | 目录里有 `.js`、`package.json` 之类 |
| `PACKAGE_DIGEST_MISMATCH` | 包被改过，或 release 不是针对这个包签的 |
| `PACKAGE_SIGNATURE_UNTRUSTED` | 没把 `truststore.json` 一起交给宿主 |
| `DEPENDENCY_MISSING` | `requires` 里的包宿主没有；先去掉或改用宿主自带能力 |
| `DECLARATIVE_PERMISSION_EXCESSIVE` | 声明了用不到的权限 |
| `DECLARATIVE_RESOURCE_NOT_STATIC` | 静态资源里写了 `{{ ... }}`、`${ ... }` 或 `$dynamic` 之类；资源不参与求值 |
| `RUNTIME_CHANNEL_CLOSED` | 包声明了 Worker / Native 通道；当前只开放进程内执行 |

## 10. 兼容承诺

`coreApi 1.0` 期间：字段只增不改、能力 ID 不复用、错误码语义不变、预算只放宽不收紧。
破坏性变更走 `2.0`，与 1.x 并存。详见 `contracts/v1/compatibility.md`。

**带自己的元数据**：`plugin.json` 顶层与 `tool` / `resource` / `trigger` 里都可以写
`x-` 开头的字段（如 `"x-owner": "team-a"`）。宿主持有但不解释、不参与授权、不影响
`planDigest`——同一份逻辑带不带注释，指纹一致。`step` 内部不支持（step 是多种形状的联合，
放宽会削弱结构识别）。

**能力版本方向**：宿主提供的协议版本必须 ≥ 你引用的能力接口版本，否则编译期
`DECLARATIVE_CAPABILITY_VERSION_INCOMPATIBLE`。这条是单向的：宿主升级不会打断旧插件，
但你不能在只支持 `1.0` 的宿主上引用 `1.2` 的能力。

## 11. 当前不支持（会明确报错，不静默降级）

| 想做的事 | 现在会怎样 | 该怎么做 |
| --- | --- | --- |
| `resources.*.value` 写模板或计算表达式 | `DECLARATIVE_RESOURCE_NOT_STATIC` | 静态内容保留字面量；动态只读内容改用 `resources.<id>.read` 计划 |
| 让插件自己产出长期存在的数据 | 声明式插件没有自己的存储 | 写进领域能力（如 `tasks.create`），由领域插件暴露为资源 |
| 依赖任务数据的某个字段长期不变 | 字段变更按契约升级处理，不会静默改数据 | 按 `capabilities.json` 里声明的字段用，不要依赖未声明字段 |
| 打包带 `.js` / `.wasm` 的包 | `DECLARATIVE_ARCHIVE_CODE_FORBIDDEN` | v1 没有任意代码通道，见 `docs/KNOWN_LIMITS.md` L3 |
| 从远程市场一键安装 | 未实现 | `plugin pack` → `sign` → `install-package`，或界面「导入本地包」 |
| 托管私钥 | 未实现，私钥归你自己 | 用 `plugin identity` 生成的密钥自行保管 |

完整的四条边界（现状 / 原因 / 替代路径 / 解除条件）见 **[`docs/KNOWN_LIMITS.md`](KNOWN_LIMITS.md)**。
