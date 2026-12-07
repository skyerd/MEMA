# 错误码 v1

所有错误都是结构化诊断：`code` + `message` + `details` + `actions`。
下面只列插件作者会直接遇到的，宿主内部码不在此表。

## 写包阶段（`plugin test` / `pack` / `sign`）

| 错误码 | 触发条件 | 处理 |
| --- | --- | --- |
| `MANIFEST_INVALID` | manifest.json 不符合 Schema | 按 `details.path` 修字段 |
| `MANIFEST_NAMESPACE_MISMATCH` | 包 ID 不以 `publisher.` 开头 | 改 `id` 或 `publisher` |
| `DECLARATIVE_ENTRY_INVALID` | `entry.module` 不是 `plugin.json`，或 JSON 非法 | 声明式包入口固定为 `plugin.json` |
| `DECLARATIVE_ARCHIVE_CODE_FORBIDDEN` | 包内出现 `.js`/`.wasm`/`package.json`/软链接 | 删除该文件；声明式包不允许代码 |
| `DECLARATIVE_ARCHIVE_ENTRY_MISSING` | 缺少 `plugin.json` 或 manifest 声明的能力 | 补齐入口或被声明项 |
| `DECLARATIVE_ARCHIVE_ENTRY_MISMATCH` | `plugin.json` 里的 tool/resource 与 manifest 不一致 | 两边保持同一份清单 |
| `DECLARATIVE_PERMISSION_MISSING` | 步骤用了未在 manifest 声明的权限 | 在 `permissions` 补声明 |
| `DECLARATIVE_PERMISSION_EXCESSIVE` | 声明了用不到的权限 | 删掉多余声明，宿主会拒绝 |
| `DECLARATIVE_PERMISSION_INVALID` | 权限 action 不在 v1 能力表 | 只能用 `capabilities.json` 里的权限 |
| `DECLARATIVE_CORE_INVOCATION_NOT_PURE` | 使用 `core.invoke` 的工具包含外部 Tool、Resource、HTTP 或其他工具依赖 | 纯计算保留 `core.invoke`；否则改用实际能力要求的权限 |
| `DECLARATIVE_TEMPLATE_TOO_LARGE` | 模板超过 64 KiB 或超过 128 个 | 拆分或压缩模板 |
| `DECLARATIVE_RESOURCE_NOT_STATIC` | 静态 `resources.<id>.value` 里出现模板占位或表达式 | 静态值保持字面量；动态数据改用只读 `read` 计划 |
| `DECLARATIVE_RESOURCE_READ_ONLY` | 动态 Resource 的 `read` 计划包含写操作或其他外部副作用 | 改为只读能力、纯计算或模板 |
| `DECLARATIVE_RESOURCE_READ_INVALID` | `value` 与 `read` 同时存在，或 `read` 使用 HTTP、本包 Tool/Resource 等禁用依赖 | 修正 Resource 结构和依赖方向 |
| `DECLARATIVE_CAPABILITY_ID_CONFLICT` | Tool、Resource 或 Event 跨类型复用同一能力 ID | 为每种能力使用不同的完整 ID |

## 安装阶段（`install-package`）

| 错误码 | 触发条件 | 处理 |
| --- | --- | --- |
| `PACKAGE_ARCHIVE_INVALID` | ZIP 结构非法、路径穿越、重名 | 用 `plugin pack` 重新打包 |
| `PACKAGE_MANIFEST_MISMATCH` | 包内 manifest 与 release.json 摘要不符 | 重新 `pack` 再 `sign` |
| `PACKAGE_SIGNATURE_INVALID` | 签名验证失败或被篡改 | 检查是否用了同一把私钥重签 |
| `PACKAGE_SIGNATURE_UNTRUSTED` | 公钥不在 truststore，或命名空间不匹配 | 把 `truststore.json` 一并交给宿主 |
| `PACKAGE_REVOKED` | 该版本已被撤销 | 升版本重发 |
| `DEPENDENCY_MISSING` | `requires` 的包未安装 | 先安装依赖，或用宿主自带的规范包 |
| `DEPENDENCY_CYCLE` | 依赖成环 | 拆分依赖 |
| `INSTALL_TXN_TERMINAL` | 同一事务已结束 | 换 `idempotencyKey` 重试 |
| `EXTENSION_CONFLICT` | `single` 扩展点出现多个贡献 | 调整 `before`/`after` 或优先级 |
| `RUNTIME_CHANNEL_CLOSED` | 包声明了 Worker / Native 通道，当前构建只开放 `host-in-process` | 改用声明式 runtime 或宿主内置实现（见 `docs/KNOWN_LIMITS.md` L3） |

## 运行阶段

| 错误码 | 触发条件 | 处理 |
| --- | --- | --- |
| `DECLARATIVE_PERMISSION_DENIED` | 运行期未授权或授权被撤销 | 让用户在宿主里重新授权 |
| `DECLARATIVE_BUDGET_EXCEEDED` | 步数/嵌套/map/输出超预算 | 拆分步骤，减少单次处理量 |
| `DECLARATIVE_EXECUTION_TIMEOUT` | 超过 `timeoutMs` | 减小批量或拆成多次调用 |
| `DECLARATIVE_STEP_FAILED` | 某一步失败，`causeCode` 保留原始码 | 按 `causeCode` 排查该步 |
| `DECLARATIVE_IDEMPOTENCY_KEY_REUSED` | 同一幂等键对应不同输入 | 每个不同输入换新键 |
| `DECLARATIVE_TRIGGER_QUEUE_FULL` | 触发队列满 | 调低触发频率或改 `latest` 合并 |
| `OPERATION_OUTCOME_UNKNOWN` | 副作用已发出但结果未知 | **不要自动重试**，先对账 |

## 一条铁律

`OPERATION_OUTCOME_UNKNOWN` 不自动重试。这是协议层保证，不是实现细节。
声明式插件里带副作用的步骤必须声明 `idempotency: "required"`，否则编译期就拒绝。
