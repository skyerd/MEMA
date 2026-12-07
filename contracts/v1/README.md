# 插件契约 v1

这是给**外部插件作者**看的唯一入口。你不需要读宿主源码，也不需要改宿主仓库。

- `coreApi`：`1.0`
- 契约版本：`1.2.0`（`1.0.0` 于 2026-12-04 冻结；后续 Minor 只新增权限、能力与可选字段）
- 插件形态：**仅声明式**（JSON + 模板，无 JS / WASM / 原生代码）

## 30 秒上手

```bash
insertall plugin new my-plugin --publisher org.example
cd my-plugin
insertall plugin test .
insertall plugin identity .
insertall plugin pack . -o my-plugin-0.1.0.iapkg
insertall plugin sign my-plugin-0.1.0.iapkg --key .mema/identity.json
```

把 `my-plugin-0.1.0.iapkg`、`.release.json`、发布者 `truststore.json` 与 `revocations.json` 四个配套文件交给宿主；撤销列表即使为空也用于固定发布者身份和后续撤销语义。

## 一个插件由什么组成

```text
my-plugin/
├── manifest.json        # 身份、版本、依赖、权限、能力声明、UI 贡献
├── plugin.json          # 工具与资源的具体步骤（8 类 Step）
├── templates/           # prompt.render 引用的纯文本模板
└── .mema/identity.json  # 你的签名私钥（不要交付，不要提交）
```

## 目录说明

| 文件 | 用途 |
| --- | --- |
| `schemas/` | 全部 JSON Schema 快照，字段以它为准 |
| `capabilities.json` | 你可以依赖的权限、扩展点、领域能力与预算，机器可读 |
| `host-catalog.json` | 宿主实际提供的能力清单（工具/资源/事件的 ID 与权限），与 `capabilities.json` 同源 |
| `base/` | 宿主内置包的清单快照：`spec-*` 规范、`runtime-*` 运行时、`plugin-tasks` 领域插件 |
| `compatibility.md` | 版本轴、兼容承诺、废弃规则 |
| `errors.md` | 你会遇到的错误码与处理方式 |
| `SHA256SUMS` | 快照摘要，`npm run contract:verify` 用它检测漂移 |

## 宿主已经给你什么（v1.2）

| 领域 | 权限 | 你拿到的东西 |
| --- | --- | --- |
| 笔记 | `notes.read` / `notes.write` | `notes.create`（工具）、`notes.list`（资源）、`note-created`（事件） |
| 通知 | `notification.read` / `notification.write` | `notifier.clear`、`notifier.log` |
| 任务 | `tasks.read` / `tasks.write` | `tasks.create/complete/reopen/remove`、`tasks.list`、`tasks.summary`、`task-created`、`task-completed` |

`tasks.*` 是**宿主自带且持久化**的领域能力（`stability: host`）：你只要声明 `requires: org.insertall.plugins.tasks`，
就能读任务、算统计、做简报，不用碰宿主的存储，也不用担心宿主升级后你的插件失效。
任务对象结构见 `capabilities.json` 的 `domainCapabilities.dataShapes.Task`。

两个可直接参考的第三方示例：

- `examples/plugins/declarative-brief/`：读任务统计并渲染简报（只依赖 `tasks.read`）
- `examples/plugins/declarative-report/`：纯静态资源型示例，零依赖

## 三条硬规则

1. **不能有代码**：包内出现 `.js` / `.wasm` / 原生模块 / `package.json` / 软链接，归档验证直接拒绝。
2. **默认拒绝**：没有在 `manifest.permissions` 里声明并获授权的动作，运行期一律失败。
3. **只增不改**：v1 内字段只新增可选字段；删字段、改语义、加必填都要等 `2.0`。

## 现在做不到的（会明确报错）

| 你想要的 | 现在 | 替代 |
| --- | --- | --- |
| `value` 静态资源里放模板 / 表达式 / `$dynamic` | 编译期 `DECLARATIVE_RESOURCE_NOT_STATIC` | 保持字面量；动态数据改用只读 `read` 计划 |
| 动态 Resource 包含写操作、HTTP 或本包递归调用 | `DECLARATIVE_RESOURCE_READ_ONLY` / `DECLARATIVE_RESOURCE_READ_INVALID` | 只用纯计算、模板和已声明的外部只读能力 |
| 插件自己的持久存储 | 声明式插件没有存储 | 写进领域能力（如 `tasks.create`） |
| 包内跑 JS / WASM / 原生代码 | `DECLARATIVE_ARCHIVE_CODE_FORBIDDEN`，通道关闭 | 声明式 runtime |
| 远程市场一键装、私钥托管 | 未实现 | `plugin pack` → `sign` → `install-package` |

原因、边界判定与解除条件：`docs/KNOWN_LIMITS.md`（仓库内）。

## 参考实现

宿主仓库里的 `templates/plugin-starter/` 是可直接通过 `plugin test` 的空模板；
`examples/plugins/declarative-report/` 是一个完整的静态资源型示例。
