# AGENTS.md

> 所有 `npm` 命令均在仓库根目录执行。原始工作区为 `/workspace/insertall/`；其上层 `design-source/`、`reports/`、`artifacts/` 不属于本仓库。下载的精简源码包不包含这些工作区材料。

本文件适用于整个工作区，约束人类开发者、编码代理和子代理。目标是让每次修改都能回到真实源码、明确任务卡和可复验证据，而不是让输出看起来完成。

## 1. 先确认事实口径

- 技术栈：Node.js `>=22.11.0`、TypeScript ESM（NodeNext）、Ajv、`node:test` 经 `tsx` 运行；参考 Shell 是零依赖 HTML/CSS/JavaScript。
- `docs/DESIGN_COMPLETE.md`、`docs/M2_PROGRESS.md` 和 `docs/M4_AI_DEVELOPMENT.md` 记录的当前注册规模是 **437 项测试**；38、185、209、314、327、371、383、384、386、400、404 等数字是历史阶段，不是删除新增测试的理由。本快照已在 Windows 上实测全量 437 项（通过 427、跳过 10，均为路线 A 不支持的 Unix socket 正向用例），Ubuntu 24.04 CI 已通过 437/437（提交 `3039566`，Run https://github.com/skyerd/MEMA/actions/runs/47856787006）；每次变更仍须记录自己实际运行的数量。
- Gate-D Go **仅限无任意代码的声明式插件渠道**。Native/Worker 任意代码渠道仍关闭；当前环境没有被证明具备 Linux hardened-os、真实设备、真实 Provider 或旧宿主生产兼容能力。
- 参考 Shell 不是网页端 IDE，不是多用户 SaaS，也不是安全沙箱。仓库没有 Playwright、可访问性自动扫描或性能 CI；托管 CI 已实际通过（Run 链接见 `docs/CORE_READINESS.md`），`main` 已启用必填检查 `verify`，但这些都不得以“已通过”写入证据。
- 文档中的“设计完成”不表示代码已实现，“模块测试通过”不表示生产发布门禁通过，“Not Run”不得改写为“通过”。

开始任务前至少阅读：

1. `README.md`；
2. `docs/CORE_READINESS.md`：核心是否够第三方只靠契约做插件，逐项带证据；
3. `docs/KNOWN_LIMITS.md`：「现在做不到什么、替代路径是什么」的唯一口径；
4. `docs/WORKSPACE_LAYOUT.md`：安装根目录的落盘契约（插件放哪、哪些目录禁改）；
5. 与任务对应的现存协议、设计和任务卡。

完整工作区还需阅读 `docs/CONTEXT_PACK.md`、`docs/DESIGN_COMPLETE.md`、`docs/M2_PROGRESS.md` 和 `docs/INCIDENT_2026-12-03_SOURCE_RESTORE.md`。正式精简包有意省略这些历史过程稿，不要求下载者还原。

## 2. 模块地图

| 路径 | 职责 | 修改时的主要约束 |
| --- | --- | --- |
| `packages/common/src/` | 结构化错误、SemVer/API 协商、标识规则、JCS、SHA-256 和通用原子文件能力 | 公共语义改动会影响所有包；保持确定性、稳定错误码和严格类型 |
| `packages/spec/src/` | 公共类型、Ajv 校验、Manifest/Profile/声明式包业务规则 | Schema 与 TS 类型同步；不得类型强转、注入默认值或加载远程 `$ref` |
| `packages/spec/schemas/` | Manifest、Profile、Catalog、Lockfile 和声明式插件 Schema | 按四条版本轴审查兼容性；增加必填字段不是 Minor 兼容变更 |
| `packages/core/src/` | 注册表、权限、事件、调度、Resolver、Kernel、撤销协调和委托 | 默认拒绝、确定性排序、单调收窄、生命周期清理；不要整体重写 Kernel |
| `packages/security/src/` | Ed25519 签名、信任库、撤销、`.iapkg` 安全解包和包验证 | 签名不等于安全；验证精确字节、命名空间、撤销和完整闭包 |
| `packages/install/src/` | CAS、安装锁、Journal、Generation、事务和恢复 | 不用半提交 Generation 激活；保留崩溃恢复与回滚语义 |
| `packages/runtime/src/` | 开发期 Worker、IPC 身份、事件/任务桥、资源治理和 OS 隔离适配端口 | development-process 不是 OS 沙箱；隔离不可用时失败关闭 |
| `packages/io/src/` | File/Network/Secret 代理、幂等、DeviceProxy、租约和命令恢复 | 真实 I/O 必须受权限和范围约束；unknown 不自动重放；真实设备仍须独立验收 |
| `packages/api/src/` | Host Admin、AI Dev、Compat 门、Provider SDK、本地物理 API、认证、审计和通道白名单 | caller 来自认证通道；Shell/AI Dev 不得成为管理面旁路 |
| `packages/declarative/src/` | 白名单表达式、静态编译、不可变计划、执行、Trigger、Resource、UI、AI 上下文、fixtures 和 Fake Host | 禁止任意代码和隐式副作用；模拟器绝不替代真实网络、设备或 OS 证据 |
| `apps/cli/src/` | 人类/AI 共用 CLI、应用装配、参考 Shell 服务、签名检视和声明式安装适配 | 复用同一 Core/Verifier，不另造跳权限路径；`autoGrant` 仅限 Demo/测试 |
| `apps/cli/src/plugin-library.ts` | 插件库：把已装插件当可合并集合，处理多发布者共存与删除回收 | 幂等键必须含基线代；同 id 只保留一个版本；信任策略只取更严格一方 |
| `apps/cli/src/base-packages.ts` | 宿主内置包注册：spec / runtime / 领域插件，按拓扑序进 Kernel 并激活 | 插件实现走白名单；清单在 `contracts/v1/base/`，代码在 `packages/domains/`，两处必须同步 |
| `packages/domains/` | 宿主自带领域插件（当前：`tasks`），用 `context.storage` 持久化 | 只暴露声明式可组合的 tool/resource/event；不引入第三方代码；数据结构变更视为契约变更 |
| `apps/shell/public/` | 零依赖参考界面、声明式 Slot 渲染、表单和 SSE 刷新 | 不注入插件脚本，不暴露宿主对象；变更需要浏览器验收 |
| `desktop/` | Electron 桌面安装向导（第一阶段）：复用 SetupService，独立依赖 | 不进入根 `npm ci`/`verify`；不得替代真实环境验收或 Windows 生产支持 |
| `MEMA.cmd` / `scripts/launch-windows.ps1` | Windows 双击启动参考 Shell（demo 模式） | 仅启动壳；不改变平台支持口径，不得包装成 Windows 生产支持 |
| `examples/` | Spec Pack、Runtime、插件、Catalog/Profile、签名发布和 AI 声明式夹具 | 使用合成数据；示例不得包含私钥、生产凭证或误导性生产承诺 |
| `tests/` | 当前全量 `node:test` 回归、对抗和端到端模块测试 | `npm test` 只展开 `tests/*.test.ts`；正向、负向、故障语义都要覆盖 |
| `scripts/copy-assets.mjs` | 构建后复制 Schema、Worker bootstrap、领域插件与 Shell 静态资产到 `dist/` | `dist` 是生成物，不是源码真相源 |
| `scripts/clean.mjs` | 删除 `dist/`、覆盖率、测试残留和旧截图 | 只删可再生产物，不碰源码与文档 |
| `scripts/screenshot.mjs` | 用 CDP 重拍安装器/工作台/仓库截图 | 运行前清空输出目录，只保留当前一轮；`MEMA_SAMPLE_DIR` 有值时才拍插件导入两态 |
| `contracts/v1/` | 冻结的插件契约：Schema 快照、`capabilities.json`、`host-catalog.json`、`base/` 基础包、兼容与错误说明 | 只读；改动必须评审后 `npm run contract:verify -- --write`；`host-catalog.json` 由内核实际能力生成，测试会比对 |
| `templates/plugin-starter/` | 第三方可直接复制的空白插件 | 必须能通过 `plugin test` |
| `docs/` | 协议、设计、任务卡、进度和门禁证据 | 状态必须区分设计、实现、模块验证、生产验收和 Not Run |

M4 文稿中的 `packages/ai-dev/*`、完整 Web IDE、MCP/新 CLI 方法等是目标模块边界；在对应任务卡实现前不得当作现有路径引用。

## 3. 架构不变量

### 3.1 协议与兼容性

1. `schemaVersion`、`coreApi`、包 `version`、`capabilityApi` 是四条独立版本轴；禁止用包版本推导接口兼容。
2. Minor 只能增加可选能力/字段；新增必填字段、扩大默认权限、改变可观察错误语义必须升 Major。Patch 不改变公共契约。
3. 包 ID 位于发布者命名空间，能力 ID 位于插件自身命名空间；ID 不复用。未知必需扩展拒绝，只有 `x-` 元数据可透传且不参与授权。
4. 激活时固定能力快照；运行中不得静默重协商。旧客户端/新服务端不得回退到高权限 API。
5. 公共错误保持稳定错误码和结构化诊断；不得泄露堆栈、凭证、完整敏感 payload 或宿主敏感路径。

### 3.2 Core 与权限

6. Tool、Resource、Prompt、Event、UI Slot 正交；Task 是运行控制对象，Stream 是响应模式，Realtime 是独立包，Compat 是 Runtime/Adapter。
7. Resource 协议层只读，写入走 Tool；Event 只通知事实，当前仅 `volatile`，不是 RPC 或持久日志；UI Slot 只接受声明式贡献。
8. 最终权限是 Manifest 请求、Profile 授予和用户当次确认的交集；约束和委托只能收窄。插件只持有绑定身份、范围、期限和撤销纪元的短期不透明令牌。
9. 插件间只能通过 Core 公共能力协作，不能交换宿主内部对象。卸载/停用必须清理能力、订阅、任务和有效授权；有反向依赖时不能卸载。
10. Profile 解析、扩展点排序、JCS 摘要、planDigest 和 Lockfile 不得依赖下载顺序、文件枚举顺序或对象键顺序。
11. 调度不是硬实时；事件可丢失；外部副作用不是 exactly-once。已分派但失联的结果是 unknown，先对账，不自动重试非幂等动作。

### 3.3 分发、运行时与界面

12. 包版本内容不可变；同版本不同摘要拒绝。撤销只增不删，不能 unrevoke；回滚不能恢复旧 TrustStore、授权、撤销列表或审计。
13. 声明式包只允许白名单声明、Schema、模板和 UI；禁止 JS/WASM/native、安装脚本、自定义 Loader、链接和额外执行入口。禁止 `eval`、`new Function`、Node `vm` 和包内动态 import。
14. 声明式副作用必须经过权限代理、IO 代理或已声明 Provider，具有静态/运行时预算、取消和幂等语义。Gate-D 不得外推为任意代码安全结论。
15. `org.insertall.runtime.local` 与 `autoGrant` 只属于显式 Legacy Trusted Local/Demo/测试路径。Managed 路径不得复用它们，也不得在 OS 隔离不可用时退化为普通同用户进程。
16. 参考 Shell 仅监听回环地址，不开放跨域或公网服务。插件 UI 不注入脚本、不伪造授权界面；高风险授权必须走可信路径。Managed Shell 必须通过 `ShellGateway`，缺少 Gateway 时失败关闭。
17. AI/网页工具只能产出不可信候选和证据；不得自动签名、发布、安装、生产授权、开启 Native，也不得访问生产 Root、TrustStore、Keyring 或 Host Admin socket。
18. Fake Host 和 CI 全绿都不能替代人工评审、独立签名、显式发布、Host Admin 授权及真实环境验收。

## 4. 工作区实际命令

在仓库根目录 `/workspace` 执行。不要虚构 `dev`、`watch`、`lint`、`test:e2e` 等当前不存在的 npm script。

| 目的 | 当前命令 | 说明 |
| --- | --- | --- |
| 按锁文件安装 | `npm ci` | 可重复安装；会重建 `node_modules`，适用于干净环境和 CI |
| 常规开发安装 | `npm install` | README 的本地入口；依赖变化必须同时审查锁文件 |
| 类型检查 | `npm run typecheck` | `tsc --noEmit`，覆盖 `packages/**/*.ts`、`apps/**/*.ts`、`tests/**/*.ts` |
| 全量测试 | `npm test` | 实际执行为 `tsx --test tests/*.test.ts`；不会自动包含子目录测试 |
| 单文件测试 | `npx tsx --test tests/shell.test.ts` | 替换为实际测试路径；调试后仍须跑全量 |
| 按名称筛选 | `npm test -- -t "参考宿主"` | 只用于定位；不能作为最终全量证据 |
| 构建 | `npm run build` | 编译到 `dist/` 并复制 Schema、bootstrap、Shell 资产 |
| M1 回归 Demo | `npm run demo` | 固定使用 `examples/catalog.local.json` 和 Demo Profile |
| 启动参考 Shell | `npm run shell` | 默认 `http://127.0.0.1:4173`，前台运行，Ctrl+C 停止；配方是 `starter.profile.json`（笔记 + 通知 + 任务） |
| 桌面安装向导 | `npm run desktop` | 需先 `npm --prefix desktop install`；Electron 独立依赖，不参与根 `verify` |
| 插件数据目录 | `shell --data <dir>` | 默认 `.mema-data/`，领域插件（如任务）落在此处；删除该目录等于清空任务数据 |
| 清理再生产物 | `npm run clean` | 删 `dist/`、覆盖率、测试残留与旧截图；`-- --keep-shots` 保留截图 |
| 重拍界面截图 | `npm run screenshot` | 先清空 `../artifacts/screenshots` 再拍当前界面，需先跑 `npm run shell` |
| 契约未漂移 | `npm run contract:verify` | 比对 `contracts/v1/` 快照与 `packages/spec/schemas`，改动经评审后 `-- --write` |
| 插件全链路 | `npm run plugin:selftest` | new → test → pack → sign → install → 重启恢复 → 调用 |
| 插件脚手架 | `npx tsx apps/cli/src/cli.ts plugin new <dir> --publisher <ns>` | 生成零依赖声明式骨架 |
| 单包安装 | `npx tsx apps/cli/src/cli.ts install-package <pkg> --release ... --trust-store ... --revocation-list ... --root ...` | 验签→CAS→Generation→装配，不走 Catalog |
| 界面导入插件 | `npm run shell` → `/manage.html` → 插件 → 导入 | 与 CLI 同一套验签流程；先预检再落盘 |
| 已安装模式 | `npx tsx apps/cli/src/cli.ts shell --installed <root>` | 从 CURRENT generation 恢复插件；宿主内置领域插件同时注册并激活，数据落在 `<root>/data` |
| CLI 帮助 | `npm run cli -- --help` | 查看当前真实子命令，不猜测参数 |
| Gate-D 专项 | `npx tsx --test tests/security-gate-declarative.test.ts` | 仅声明式对抗矩阵，仍须全量回归 |

常用只读/开发 CLI：

```bash
npm run cli -- validate examples/plugins/notes/manifest.json
npm run cli -- resolve --catalog examples/catalog.local.json --profile examples/profiles/demo.profile.json
npm run cli -- capabilities --catalog examples/catalog.local.json --profile examples/profiles/demo.profile.json
```

`npm run cli -- install ... --root <dir>` 会写安装状态，不能在未审查目录上执行。签名发布示例的验证命令见 `docs/GATE_D_EVIDENCE.md`。

## 5. 任务卡流程

1. **选定一张卡**：记录任务 ID、需求来源、设计章节、允许修改文件和明确非目标；一次只实现一张卡。没有任务卡时先补任务拆分和追溯关系，不直接扩大范围。
2. **检查环境**：确认源码和测试目录真实存在、依赖与 Node 版本满足要求。目录突然为空、checkpoint/源码状态异常或任务前提不成立时立即停止并报告。
3. **建立基线**：独立运行 `npm run typecheck`、`npm test`、`npm run build`；涉及 M1 链路再运行 `npm run demo`。区分预先失败和本次回归。
4. **最小实现**：只改任务卡范围，复用现有 Spec、Compiler、Runtime、Verifier 和 Gateway；添加正向、负向、故障/对抗测试。不得通过改需求、删测试或放宽断言获得绿灯。
5. **审查兼容与安全差异**：检查四版本轴、Schema、权限、资源范围、Origin、副作用、幂等、撤销、日志和依赖变化。触及核心协议、撤销线性化点、执行闭包或 OS 信任边界时停止并重新设计。
6. **运行完成门槛**：见下一节。子代理的报告只作线索，主线程必须独立复跑类型、全量测试和构建。
7. **记录证据**：在任务卡允许的进度/证据文档中记录精确命令、实际测试数、环境、变更摘要、失败项、Not Run 和剩余风险。绑定 commit/Revision、candidate/artifact/plan/evidence digest（适用时）。
8. **交付与交接**：列出实际文件、证据、未决问题及回滚方式。未达到真实环境、认证或宿主条件时明确 No-Go，不用局部补丁或文案绕过。

## 6. 类型、测试、构建与浏览器门槛

### 每个代码任务都必须满足

- [ ] `npm run typecheck` 零错误。
- [ ] 类型豁免扫描无匹配：

  ```bash
  grep -R -E "@ts-nocheck|@ts-ignore|@ts-expect-error" packages tests apps
  ```

  无输出才是通过；`grep` 因“无匹配”返回状态 1 是预期，不要为消除状态码而引入伪匹配或改用忽略检查。
- [ ] 不新增批量 `any`、非空断言/强制断言绕过、宽松编译选项或排除失败文件。
- [ ] `npm run verify` 全绿：typecheck → 全量测试 → 契约快照 → 文档基线校对 → 插件全链路 → 构建。只跑 `npm test` 不够，文档里的"当前 N 项"会随新增测试漂移，这一条由 verify 自动比对。
- [ ] `npm test` 全量通过，保留 M2-D06 的 314 项回归下限并加入本任务新增测试；记录实际总数，不追逐固定数字而删改测试。
- [ ] `npm run build` 通过；`npm run demo` 保持 M1 链路。构建产物不作为源码或测试证据替代品。
- [ ] 新能力有正向、默认拒绝/非法输入、故障/取消/超时/撤销等与范围相符的测试；服务、Worker、定时器和临时目录均清理。
- [ ] 所有结果来自实际执行。网络、浏览器、硬件、OS 或宿主未运行时标 Not Run，不能写“理论上通过”。

### 涉及 Shell 或未来 Web IDE 的额外门槛

- [ ] 启动真实 `npm run shell`，至少验收桌面与 390px 窄屏、初始加载、创建笔记、Resource/Feed 刷新、SSE 事件、非法输入和服务断开表现。
- [ ] 记录浏览器名称/完整版本、OS、视口、精确代码版本、步骤与结果；保存无敏感信息的必要截图/日志。
- [ ] 检查键盘、焦点、表单标签、错误提示和插件文本注入；不能用接口测试代替浏览器验收。
- [ ] 当前仓库没有 Playwright/axe/性能脚本。新增这些门禁前必须单独审查依赖、配置和测试；不存在自动结果时明确 Not Run。网页 IDE 目标验收见 `docs/WEB_IDE_ENGINEERING.md`。
- [ ] 浏览器条件不可用或必测项未跑时，UI 任务不得宣称完整验收通过。

## 7. 禁止事项

1. **禁止从 `dist` 批量恢复、反编译或复制生成源码**；禁止用 shell 批量复制、重写、生成 `packages/*/src`、`apps/*`、`tests`。发现目录异常先停，不自行扩大“环境修复”范围。
2. 禁止添加 `@ts-nocheck`、`@ts-ignore`、`@ts-expect-error`，禁止用批量 `any`、关闭 strict、排除文件或修改测试脚本来掩盖错误。
3. 禁止删除、跳过、重命名或改写基线测试以掩盖回归；禁止失败后反复重跑直到偶然通过而不定位原因。
4. 禁止把 `dist`、`node_modules`、临时安装目录或测试输出提交为源码；禁止在证据尚未保留时清理事故相关产物。
5. 禁止在声明式包/AI 候选中引入任意代码、远程 `$ref`、动态 Origin/Tool、安装脚本、通配扩权或真实凭证。
6. 禁止让 Shell、AI Dev、MCP、浏览器或 CI 获得签名、发布、生产安装、生产授权、Native 开启或通用 Shell/任意文件/任意 HTTP 能力。
7. 禁止把普通开发进程、容器、WASM、签名或独立进程单独宣称为完整安全边界；禁止用 mock 替代 Linux OS 拒绝、真实 Provider、设备或宿主兼容证据。
8. 禁止虚构服务器、CI 作业、缓存命中、浏览器矩阵、性能数字、OS 沙箱或宿主兼容结果。未配置的 CI 是“未配置”，不是“全绿”。
9. 禁止提交私钥、ticket、令牌、真实用户数据、完整敏感 prompt/transcript、生产路径或含秘密的测试快照。
10. 禁止 AI 自动批准自己的变更；签名者、发布者、安装/授权角色保持独立，人类评审绑定精确制品字节。

事故背景和恢复纪律详见 `docs/INCIDENT_2026-12-03_SOURCE_RESTORE.md`，贡献评审要求见 `CONTRIBUTING.md`。
