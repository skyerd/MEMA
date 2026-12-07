# CONTRIBUTING.md

感谢贡献 InsertAll。本项目优先保证协议兼容、默认拒绝、可复现证据和源码可维护性。人类与 AI 生成变更遵循同一门槛；AI 产物始终是不可信候选。

> 当前工作区已初始化 Git 基线并推送到公开仓库 `skyerd/MEMA`。远端 CI 已实际通过，`main` 已启用默认分支保护，必填检查为 `verify`（strict）；PR 评审数量尚未强制。以下是托管仓库应采用的合作约定；维护者应把实际平台、必填检查和联系方式补充到本文。

## 1. 开始之前

1. 阅读 `AGENTS.md`、`README.md`、`docs/DESIGN_COMPLETE.md` 和对应任务卡。
2. 使用 Node.js `>=22.11.0`，在仓库根目录执行 `npm ci`（或本地开发按 README 使用 `npm install`）。
3. 选择一张任务卡，确认需求来源、设计章节、文件范围和非目标；不要在一个 PR 中混入多张独立任务卡或无关重构。
4. 先运行基线：

   ```bash
   npm run verify
   npm run demo
   ```

   `npm run verify` 依次跑 typecheck、全量测试、契约快照校验、**文档基线校对**、插件作者全链路与构建；
   其中"文档基线校对"会用本次真实测试数去比对 `M2_PROGRESS`、`DESIGN_COMPLETE`、`CONTEXT_PACK`、
   `ROADMAP`、`M4_AI_DEVELOPMENT`、`AGENTS`、本文件里的"当前 N 项"，不一致即失败。
   当前注册规模为 437 项测试；本快照 Windows 本地通过 427、跳过 10，Ubuntu 24.04 CI 通过 437/437（提交 `3039566`，Run https://github.com/skyerd/MEMA/actions/runs/47856787006）。记录实际输出和已有失败，不能用历史数字代替本次执行。
5. 如果源码/测试目录突然为空或状态异常，立即停止；不得从 `dist` 批量恢复，不得以“修复环境”为由扩大任务范围。

## 2. 分支与 Pull Request

### 2.1 分支

- 从维护者确认的默认分支最新提交切出；不要假定当前快照的默认分支名称。
- 推荐命名：`<task-id>/<short-slug>`，例如 `m4-06/deterministic-fixtures`；无任务卡的小型修复可用 `fix/<short-slug>` 或 `docs/<short-slug>`。
- 一个分支聚焦一个可独立审查、独立回滚的目标。协议、安全、Schema 和 Web UI 的无关变化不要捆绑。
- 不提交 `node_modules/`、`dist/`、`.insertall/`、`coverage/`、`test-artifacts/`、日志、临时密钥或本地 checkpoint。
- 不执行强推默认分支、改写已发布历史或未经要求的破坏性 Git 操作。需要同步基线时保留可审查的变更关系。

### 2.2 PR 必须包含

- **任务与追溯**：任务卡 ID、需求链接、设计章节、实现文件和证据链接。
- **范围与非目标**：实际改了什么，明确没有实现什么；区分设计、模块实现、生产接入和发布状态。
- **兼容差异**：四条版本轴、Schema、公共错误、Manifest/Profile/Catalog/Lockfile、旧客户端和示例是否变化。
- **安全差异**：权限 action/resource/constraints、Origin、副作用、幂等、撤销、委托、真实 I/O、日志和凭证边界。
- **测试证据**：实际命令、退出结果、实际测试数、Node/OS/浏览器环境；未运行项写 Not Run 及原因。
- **UI 证据**：桌面和 390px 窄屏、键盘/焦点、错误状态、事件刷新；自动浏览器、可访问性和性能门禁不存在时不得伪造。
- **风险与回滚**：剩余风险、故障注入空白、回滚步骤，以及回滚是否涉及 Generation、撤销或外部 unknown 对账。
- **依赖与许可证**：新增/升级原因、锁文件差异、直接及传递许可证审查、审计结果或网络限制。
- **AI 来源（适用时）**：模型/工具公开版本、上下文与候选摘要、修复历史摘要和人工评审记录；不要求或提交隐式思维链。

至少由一名未实现该变更的评审者审查。涉及权限、签名、撤销、安装事务、OS 边界、凭证或 AI 发布链路时，还需要安全评审；没有合格评审者时保持阻塞，不能自审代替。

## 3. 提交风格

本约定从本文生效，不宣称既有历史已经遵循。

采用 Conventional Commits 的简化形式：

```text
<type>(<scope>): <简明说明>
```

- `type`：`feat`、`fix`、`docs`、`test`、`refactor`、`build`、`ci`、`chore`、`revert`。
- `scope`：优先使用模块或任务域，如 `spec`、`core`、`declarative`、`local-api`、`shell`。
- 标题描述可观察意图，不写“update files”“fix everything”；正文说明原因、兼容影响和证据。
- 一个提交只做一类逻辑变化；把生成物、批量格式化和无关重命名分开，避免遮蔽安全差异。
- 提交信息不得包含凭证、敏感 payload、真实用户数据或未公开漏洞细节。
- `docs:` 提交不能把未执行的命令写成通过；`feat:` 必须有对应实现和测试，不能只有设计文稿。

## 4. 测试要求

### 4.1 完成门槛

每个代码 PR 必须由提交者运行，并由评审/主线程按需独立复跑：

```bash
npm run verify   # typecheck + 全量测试 + 契约 + 文档基线 + selftest + 构建
npm run demo      # M1 链路不回归
```

定位问题可使用：

```bash
npx tsx --test tests/shell.test.ts
npm test -- -t "参考宿主"
npx tsx --test tests/security-gate-declarative.test.ts
```

单文件或名称筛选只用于调试，不能替代全量。`npm test` 当前只匹配 `tests/*.test.ts`，新增子目录不会自动被纳入；若要增加浏览器或其他套件，必须在同一变更中明确 npm script、CI 入口和全量回归关系。

类型豁免扫描必须无结果：

```bash
grep -R -E "@ts-nocheck|@ts-ignore|@ts-expect-error" packages tests apps
```

无匹配时 `grep` 的退出状态 1 表示检查通过。禁止新增类型豁免、批量 `any`、关闭 strict、排除失败文件或删测试求绿。

### 4.2 测试设计

- 每项能力包含正向、默认拒绝/非法输入和与风险相符的故障测试；权限、副作用和供应链变更还需对抗用例。
- 失败断言同时检查错误码、状态机和“没有发生什么”：未越权读、未写生产状态、无第二次物理动作、无敏感日志、审计完整。
- 使用合成数据、临时 Root/TrustStore、测试密钥和显式 Fake Host；单元/模块测试不访问真实网络、设备、生产凭证或其他工作区。
- HTTP 测试优先使用端口 0，并在 `finally` 关闭服务；清理 Worker、订阅、定时器、临时目录和后台任务。
- 时间、随机和性质测试固定/记录 seed，避免真实 sleep 作为正确性依据；同输入的摘要、计划和调用顺序必须确定。
- 不用重试掩盖 flaky。失败时保留首次日志、定位并修复；安全负例、基线测试和证据完整性检查不得隔离后照常发布。
- 当前仓库没有 golden 文件、Playwright 或 axe 套件。引入时须有独立评审和人工差异说明，不提供“一键接受全部变化”的默认流程。

## 5. Schema 与兼容审查

任何公共结构或行为变化都要在 PR 中回答下表；不适用也要说明理由。

| 审查项 | 必须说明/验证 |
| --- | --- |
| 四条版本轴 | 修改的是 `schemaVersion`、`coreApi`、包 `version` 还是 `capabilityApi`；不得混用，包版本不决定兼容性 |
| Minor/Major/Patch | Minor 只加可选能力/字段；新增必填字段、扩权、改变错误语义升 Major；Patch 不改变可观察契约 |
| Schema 严格性 | TS 类型、JSON Schema、示例和 fixtures 同步；关闭类型强转/默认值注入，拒绝额外字段、危险属性和远程 `$ref` |
| 未知字段与扩展 | 未知必需字段/扩展拒绝；只有 `x-` 元数据可透传，不参与授权、路由或评审决策 |
| 命名空间与不可变性 | 包/能力 ID 归属正确且不复用；同 id@version 不同 digest 拒绝 |
| 解析与摘要 | Profile/Resolver、扩展点顺序、Lockfile `snapshotHash`、JCS、`planDigest` 对键顺序和枚举顺序保持稳定 |
| 错误与结果语义 | 稳定错误码、字段路径、`retryable/outcome` 一致；unknown 不等于失败或可安全重试 |
| 权限与副作用 | 声明、推导、实际调用一致；只收窄，不自动补权限或取合并权限并集；新增外部写需显著评审 |
| 生命周期与恢复 | 激活/停用/卸载清理完整；安装恢复、撤销、回滚不恢复旧授权或伪造外部回滚 |
| 新旧客户端 | 旧输入、旧错误处理和新旧服务协商有测试；缺失方法明确不可用，不转发高权限 API |
| 示例与证据 | 更新受影响的 Catalog/Profile/fixtures/goldens 和设计文档；证据绑定精确 Revision/制品，不沿用旧批准 |

修改核心协议、撤销线性化点、完整执行闭包或 OS 信任边界时，先停止实现并重新进行架构/安全评审，不能用局部兼容补丁规避。

## 6. 发布证据与角色隔离

### 6.1 构建不等于发布

- 根 `package.json` 当前为 `private: true`；不得据此假定存在 npm 发布流程，也不要擅自执行公开发布。
- `npm run build` 只生成 `dist/`，不是签名、发布或生产验收。
- 当前恢复快照没有可核实的发布 CI 执行结果。发布证据必须来自实际执行并标明环境，不能用模块测试或 AI 自评替代。
- 声明式 Gate-D、Native/Worker、真实 Provider、真实设备和旧宿主兼容是独立门禁；一个 Go 不覆盖另一个。

### 6.2 可复验入口

签名声明式示例可按 `docs/GATE_D_EVIDENCE.md` 复核：

```bash
npx tsx --test tests/security-gate-declarative.test.ts

npm run cli -- verify-package \
  --release examples/releases/declarative-report-0.1.0.release.json \
  --artifact examples/artifacts/declarative-report-0.1.0.iapkg \
  --trust-store examples/truststores/declarative-publisher.trust.json \
  --revocation-list examples/revocations/declarative-main.revocations.json
```

只读检视使用当前 CLI 的 `inspect-release` 与 `revocation-inspect`，具体参数以 `npm run cli -- --help` 为准。

发布证据至少绑定：

```text
源码 commit / 不可变 Revision
→ Profile digest + Lockfile snapshotHash + 信任/撤销快照
→ candidateDigest + planDigest + 权限/副作用差异
→ fixtures/测试 run + 故障矩阵 + 浏览器/性能结果或 Not Run
→ 精确 artifactDigest + 构建环境
→ 独立人工 ReviewAttestation
→ 分离 PackageRelease 签名 + keyId + verify-package 结果
→ 显式 Catalog 发布记录
→ Host Admin 另行授权、安装、激活/回滚和审计
```

任何候选字节、Manifest、计划、依赖或证据变化都会使旧批准失效。Reviewer、Release Signer、Catalog Publisher、Host Admin/Installer 不得被同一 AI 会话或“CI 全绿”自动串联。发布不等于安装，安装不等于授权，签名不等于代码安全。

## 7. 许可证与依赖审查

项目源码采用 `LICENSE` 中的 MIT 许可证。新增或升级依赖时：

1. 优先复用现有 Node/TypeScript/Ajv 能力和既有模块；说明新依赖解决的问题、替代方案、维护状态及 runtime/dev 范围。
2. 提交 `package.json` 与 `package-lock.json` 的一致最小差异；使用 `npm ci` 验证锁文件可重复安装，不手工伪造锁文件。
3. 审查直接和传递依赖的许可证文本、NOTICE/版权要求及与 MIT 分发的兼容性。发现 Copyleft、非商业、来源不明或许可证冲突时暂停并交维护者/法务决定，不自行宣布兼容。
4. 使用 `npm ls --all` 检查实际依赖树和无效/重复状态。`npm audit` 只能在真实访问审计服务时记录结果；网络不可用写 Not Run，不能把无报告写成无漏洞。
5. 审计工具只是辅助，还需审查安装脚本、网络行为、维护者/版本突变、制品摘要和凭证访问。高危问题未处置前不得发布。
6. 声明式插件候选不因为项目已有依赖而获得 `package.json`、生命周期脚本、Loader、远程 `$ref`、JS/WASM/native 或额外入口；这些仍由 D01 白名单零容忍拒绝。
7. 浏览器、Playwright、 axe、编辑器或 SBOM 工具的新增依赖也属于供应链变更，需独立任务范围、锁文件与浏览器制品版本记录。

## 8. 漏洞披露

不要在公开 Issue、PR、日志、截图或讨论中披露未修复漏洞、利用链、凭证、私钥或真实用户数据。

- 优先使用托管平台的**私密安全报告**功能；若平台未启用，私下联系维护者并请求安全联系人。当前快照没有已核实的专用安全邮箱，不能虚构地址。
- 报告包含：受影响版本/commit/artifactDigest、环境与渠道（Declarative/Native/Shell/AI Dev）、影响、最小复现、预期/实际结果、建议缓解和是否已公开。使用合成数据并移除秘密。
- 对权限绕过、任意代码执行、签名/撤销绕过、生产凭证泄露或真实外部副作用，立即停止相关发布/演练并保护证据；不要通过在公网重复利用来“确认”。
- 修复和公开时间由报告者与维护者协调；本文不虚构响应 SLA。公开说明应准确区分已验证修复、模块级缓解和仍需真实环境验证的部分。
- 安全修复至少包含回归/对抗测试、影响范围、升级或撤销建议。涉及已发布制品时遵循单调撤销和独立发布流程，不删除历史审计或提供 unrevoke。

一般安全问题可参考 `docs/SECURITY.md`；未公开漏洞仍须走上述私密渠道，而不是普通功能 PR。
