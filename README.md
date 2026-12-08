# MEMA

MEMA 是一个模块化插件应用基板：核心保持稳定，能力、界面和适配器按 Profile 组合。第三方作者可以只读冻结契约，开发、签名并安装声明式插件，无需修改宿主核心。

当前包含可运行的协议核心、参考宿主、本地签名分发、安装事务、声明式运行时和 IO 代理模块。它仍是开发基板，不是完整生产版。

## 快速开始

要求 Node.js `>=22.11.0`。

```bash
npm install
npm run verify   # 类型 + 全量测试 + 契约 + 文档基线 + 插件全链路 + 构建
npm run demo
npm run shell
```

Windows 也可以直接双击仓库根目录的 `MEMA.cmd`：启动器会检查 Node 版本、按需安装依赖、选择空闲端口（默认 4173）并打开浏览器。它运行同一个参考 Shell 的 demo 模式，属于演示/开发入口，不是 Windows 生产支持；Managed 模式与 Local API 仍只支持 Linux/WSL2。

桌面安装向导（第一阶段）：

```bash
npm --prefix desktop install
npm run desktop
```

它打开 Electron 原生安装窗口，按概览、许可、位置、类型、内容、确认、进度、完成走完整流程，复用 `apps/cli/src/setup-service.ts`。使用者与开发者模式都可以勾选运行组件；开发者模式还可选择协议与 Schema，并支持全选/清空。安装位置支持系统文件夹选择、默认位置和已有安装提示。安装后可在概览查看插件与协议、打开目录、修复、重新安装、卸载（默认保留 `data/`），并可打开参考工作台。`desktop/` 有独立依赖，不进入根目录 `npm ci` 或核心 CI；当前是开发/演示入口，尚未打包签名。

参考宿主默认监听 `http://127.0.0.1:4173`：

- `/setup.html`：安装应用与协议；
- `/manage.html`：导入、查看和移除签名插件；
- `/repository.html`：只读能力仓库；
- `/`：笔记、通知、任务和声明式插件工作台。

## 当前能力

- 四条独立版本轴：`schemaVersion`、`coreApi`、包 `version`、`capabilityApi`。
- Manifest、Profile、Catalog、Lockfile 和声明式插件的严格 Schema 校验。
- Tool、Resource、Event、UI Slot、确定性依赖解析和扩展点排序。
- 默认拒绝的权限交集、通配符子集检查、约束收窄、短期 Token、撤销与审计。
- 安装确认产生的 Grant 可绑定制品摘要并持久化；次数、期限和撤销不会因重启重置。
- Ed25519 签名、多发布者 TrustStore/RevocationList、`.iapkg` 安全解包、CAS、Journal、Generation 和恢复。
- 声明式插件只含 JSON、Schema、模板与 UI；无 JS/WASM、安装脚本或任意代码入口。
- `core.invoke` 纯计算、`event.subscribe`、静态 Resource 和只读动态 Resource 计划。
- 内置持久任务领域；存储损坏失败关闭，写入原子化，并有单值与插件总量配额。
- 回环参考 Shell，带 Host、绝对 URI、Origin、Fetch Metadata、严格 JSON 和每启动 CSRF 防护。
- 文件、网络、密钥与设备代理模块；真实 Provider、设备和生产 OS 隔离仍需独立接入验收。

## 插件作者入口

只需阅读 `contracts/v1/` 和 `docs/PLUGIN_AUTHORING.md`，不要依赖 `packages/*/src` 的内部实现。

```bash
npm run cli -- plugin new my-plugin --publisher org.example
npm run cli -- plugin test my-plugin
npm run cli -- plugin identity my-plugin
npm run cli -- plugin pack my-plugin --out my-plugin-0.1.0.iapkg
npm run cli -- plugin sign my-plugin-0.1.0.iapkg --key my-plugin/.mema/identity.json
```

也可以通过 `npm run plugin:selftest` 执行 new → test → pack → sign → install → 重启恢复 → 调用的完整示例链路。`.mema/` 中的私钥不得交付或提交。

## 目录

```text
apps/cli             CLI、应用装配、插件库与参考宿主服务
apps/shell/public    零依赖参考界面
packages/common      错误、版本、标识、JCS 与摘要
packages/spec        公共类型、Schema 与校验
packages/core        注册表、权限、事件、调度、解析与内核
packages/declarative 白名单表达式、编译器、执行器与生命周期
packages/security    签名、信任、撤销与安全解包
packages/install     CAS、安装事务、代际与恢复
packages/io          File/Network/Secret/Device 代理
packages/runtime     开发期 Worker 与隔离适配端口
packages/domains     宿主内置任务领域
contracts/v1         冻结插件契约、能力目录与基础包清单
templates            第三方插件骨架
examples             示例包、Profile、Catalog 与签名发布夹具
tests                模块、对抗和端到端测试
scripts              构建、契约校验与全链路验证
docs                 用户、插件作者和贡献者必需文档
```

## 常用命令

```bash
npm run typecheck
npm run build
npm run contract:verify
npm run plugin:selftest
npm run demo
npm run cli -- --help
npm run cli -- validate examples/plugins/notes/manifest.json
npm run cli -- resolve --catalog examples/catalog.local.json --profile examples/profiles/demo.profile.json
npm run cli -- capabilities --catalog examples/catalog.local.json --profile examples/profiles/demo.profile.json
```

安装根目录、插件投放口、数据保留和正确卸载方式见 `docs/WORKSPACE_LAYOUT.md`。不要手改 `packages/`、`generations/`、`CURRENT` 或 `.mema/` 内部状态。

## 安全状态

声明式 Gate-D 只覆盖无任意代码渠道，不代表任意不可信代码安全。`org.insertall.runtime.local` 是受信任开发运行时，不是沙箱；Native/Worker 任意代码渠道保持关闭。Shell 不是公网、多用户服务或生产安全边界。

插件导入、升级和移除后需要重启宿主；当前没有热加载。远程市场、账号、密钥托管、真实 Provider/设备、旧宿主生产兼容和 Linux hardened-os 尚未完成。完整边界见 `docs/KNOWN_LIMITS.md`。

平台支持按路线 A：目标平台为 Linux/WSL2；Windows 原生 Local API 与 POSIX 权限语义明确不支持，只保留平台无关能力。Linux/WSL2 全量回归仍需在 CI 或真实环境中执行，当前为 Not Run。

## 文档

- [插件开发指南](docs/PLUGIN_AUTHORING.md)
- [插件契约 v1](contracts/v1/README.md)
- [核心就绪检查](docs/CORE_READINESS.md)
- [安装根目录规范](docs/WORKSPACE_LAYOUT.md)
- [已知边界](docs/KNOWN_LIMITS.md)
- [协议核心](docs/PROTOCOL.md)
- [声明式运行时](docs/M2D_DECLARATIVE_RUNTIME.md)
- [安全与隔离](docs/SECURITY.md)
- [参考宿主](docs/REFERENCE_SHELL.md)
- [调度架构](docs/SCHEDULER.md)
- [Gate-D 证据](docs/GATE_D_EVIDENCE.md)
- [工作区约束](AGENTS.md)
- [贡献与评审](CONTRIBUTING.md)

当前注册 437 个顶层测试。2026-12-07 在 Windows 22.23.3 上执行全量回归：通过 427、跳过 10（win32 不支持的 Unix socket 正向用例）、失败 0。平台支持按路线 A：目标平台为 Linux/WSL2，Windows 原生不作为支持目标。GitHub Actions 已实际执行并通过（Ubuntu 24.04 / Node 22.11.0，437/437 通过、0 失败，提交 `3039566`）：https://github.com/skyerd/MEMA/actions/runs/47856787006 。最新管理页浏览器验收、真实硬件和生产环境验收仍未声明通过；`main` 已启用分支保护，必填检查为 `verify`。

## 许可证

MIT
