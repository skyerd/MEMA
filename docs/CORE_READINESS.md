# 核心就绪检查

> **判定标准**：一个没参与过内核开发的作者，只读 `contracts/v1/` 和 `docs/PLUGIN_AUTHORING.md`，
> 能不能做出一个装得上、跑得起来、删得干净的插件，且不需要改宿主一行代码。
>
> 这份文档是这条标准的检查记录，不是路线图。每一项都必须能指向代码或测试；
> 做不到的项直接标 ❌ 并写清缺什么。

复核命令：`npm run verify`（typecheck → 全量测试 → 契约快照 → 文档基线 → 插件全链路 → 构建）。

## 一、检查表

| # | 维度 | 状态 | 证据（可复核） | 谁能改 |
| --- | --- | --- | --- | --- |
| 1 | 契约冻结 | ✅ | `contracts/v1/` 27 文件 + `SHA256SUMS`；`contract:verify` 同时校验"快照未变"与"Schema 与 `packages/spec/schemas` 同源" | 宿主，走版本评审 |
| 2 | 四条版本轴 | ✅ | `schemaVersion` / `coreApi` / `version` / `capabilityApi`；兼容只看后两者，不用插件 `version` 推断 | 宿主 |
| 3 | 能力面与实现一致 | ✅ | `tests/tasks-domain.test.ts`「host-catalog 声明的能力与内核实际注册的能力完全一致」逐条比对 ID/权限/副作用 | 宿主 |
| 4 | 安装事务 | ✅ | `ProfileInstaller`：CAS + Journal + Generation + `CURRENT` 原子切换；`tests/install-transaction.test.ts` 覆盖故障点注入与回滚 | 宿主 |
| 5 | 插件生命周期 | ✅ | `plugin list / add / remove`；`tests/plugin-lifecycle.test.ts` 8 项（含"连续装两个不互相顶掉"） | 宿主 |
| 6 | 权限 | ✅ | 编译期：声明未用 → `DECLARATIVE_PERMISSION_EXCESSIVE`，用未声明 → `..._MISSING`；运行期逐次授权 + 撤销 epoch | 宿主 + 插件作者 |
| 7 | 执行安全 | ✅ | 声明式无任意代码；归档禁 `.js`/`.wasm`；步数 32 / 超时 5s / 模板 64 KiB 预算 | 宿主 |
| 8 | 签名与信任 | ✅ | Ed25519 双校验（摘要 + 发布者）；TrustStore 合并取更严策略；RevocationList 参与 `checkRelease` | 宿主 |
| 9 | 存储 | ✅ | `context.storage` 按包隔离目录、key 白名单、单值 1 MiB、每插件默认 16 MiB/1024 键；串行原子写、损坏失败关闭并带 `revision` | 宿主 |
| 10 | 布局与运维 | ✅ | `docs/WORKSPACE_LAYOUT.md`：`inbox/` 投放、`plugins/<id>/` 视图、`data/plugins/<id>/` 数据 | 宿主 |
| 11 | 兼容性 | ✅ | `tests/compat-version.test.ts` 5 项：旧插件在新宿主、越界引用能力被拒、`x-` 元数据不改 `planDigest` | 宿主 |
| 12 | 诊断 | ✅ | 稳定错误码表 `contracts/v1/errors.md`；`plugin test` 9 项检查，编译失败带 `(at #/resources/<id>/value/note)` | 宿主 |
| 13 | 无人值守回归 | ✅ | `.github/workflows/verify.yml` 已在 Ubuntu 24.04 / Node 22.11.0 实际通过：437/437、0 失败，提交 `3039566`，Run https://github.com/skyerd/MEMA/actions/runs/47856787006 ；`main` 已启用分支保护，必填检查 `verify`（strict） | 宿主 |
| 14 | 远程分发 | ❌ | 只有本地链路（pack → sign → add）。远程市场、密钥托管未做，见 `KNOWN_LIMITS.md` | — |
| 15 | 数据配额 | ✅ | 单值 1 MiB；每插件默认 16 MiB 逻辑字节、1024 键；超限拒写并提供 `usage()`，见 `KNOWN_LIMITS.md` | 宿主 |

**当前能力面**（`contracts/v1/host-catalog.json`，契约 v1.2.0）：7 个工具、4 个资源、3 个事件、
8 个权限 action、2 个 UI 扩展点。够做什么、不够做什么：

- 够：读写笔记/通知/任务，按条件聚合，通过静态值或只读 `read` 计划提供 Resource，出文本面板与侧栏入口，定时触发。
- 不够：长时间后台任务、跨设备、任意文件系统；网络请求仍受 settings 白名单与权限约束。
- 新增能力由宿主发布，插件通过 `requires` + `capabilityApi` 声明依赖；**插件不能自己扩能力面**。

"谁能改"一栏的含义：插件作者只应改自己的包。标"宿主"的能力、权限、字段，
任何变动都要走 `contracts/v1/compatibility.md` 的流程，不能顺手改——
一改，所有已装插件就得重签。

## 二、第三方只需要依赖什么

```
依赖这三样，不要依赖 packages/*/src 里的任何实现：
1. contracts/v1/schemas/      我写的文件长什么样
2. contracts/v1/capabilities.json  我能调用什么、要什么权限
3. contracts/v1/errors.md     我会收到哪些错误、意味着什么
```

配套文档：[`PLUGIN_AUTHORING.md`](PLUGIN_AUTHORING.md)（怎么写）、
[`WORKSPACE_LAYOUT.md`](WORKSPACE_LAYOUT.md)（装到哪）、
[`KNOWN_LIMITS.md`](KNOWN_LIMITS.md)（做不到什么）。

## 三、什么会破坏兼容

会（必须升 Major）：给已有 Step 加必填字段、改表达式求值语义、改权限判定顺序、
改幂等键生成规则、删除或改名已有字段。

不会：新增可选字段、新增 Step 类型、新增能力 ID、新增权限 action、新增扩展点、
`x-` 前缀元数据。

完整清单在 `contracts/v1/compatibility.md`，那里是唯一口径。

## 四、每次发版前复核

```bash
npm run verify        # 六阶段；文档里的"当前 N 项"不符会直接失败
npm run demo          # M1 链路不回归
npm run screenshot    # 界面两态（需先起 shell，可选 MEMA_SAMPLE_DIR 给导入预览）
```

`verify` 里的“文档基线校对”会拿本次真实测试数比对源码仓库中的七份状态文档，不一致就列出文件与行号。正式精简包通过 `.mema-package.json` 标识，只校对实际随包交付的状态文档；省略历史过程稿不会被误判为源码缺失。
