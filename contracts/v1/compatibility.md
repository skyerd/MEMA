# 兼容与版本策略 v1

## 四条版本轴

| 字段 | 当前值 | 含义 | 谁改 |
| --- | --- | --- | --- |
| `schemaVersion` | `1` | manifest.json / plugin.json 的文件结构 | 宿主 |
| `coreApi` | `1.0` | 插件与核心的协议 | 宿主 |
| `version` | 自定义 SemVer | 你这一个插件的版本 | 插件作者 |
| `capabilityApi` | `1.0` | 单个能力的接口版本 | 宿主 |

**不要用插件 `version` 推断兼容性。** 兼容只看 `coreApi` 与 `capabilityApi`。

## 冻结承诺（v1 期间宿主必须遵守）

1. 已有字段：不删除、不改名、不改类型、不加必填。
2. 已有能力 ID：不复用、不改变语义。废弃时保留 ID，标记 `deprecated`，至少保留一个大版本。
3. 已有错误码：不改语义。语义要变就发布新码。
4. 扩展点：`org.insertall.ui.feed@1`、`org.insertall.ui.sidebar@1` 的基数与冲突策略不变。
5. 预算默认值：步数 32、if 嵌套 8、表达式节点 16、超时 5000ms、模板 64 KiB / 128 个。只允许放宽，不允许收紧后不通知。

## 允许的新增（不算破坏）

- Manifest 新增可选字段（带默认值，旧插件不写也能跑）。
- `plugin.json` 新增 Step 类型（旧宿主遇到未知 Step 会拒绝该包，因此走 `capabilityApi` 次要版本声明）。
- 新增权限 action、新增扩展点、新增能力 ID。
- 新增 `x-` 前缀元数据（宿主原样透传，不参与授权）。

## 版本记录

| 契约版本 | 变更 | 对旧插件影响 |
| --- | --- | --- |
| `1.0.0` | 首版冻结：10 个示例能力、2 个扩展点、4 个权限 | — |
| `1.1.0` | 新增任务领域：`tasks.read` / `tasks.write` 权限，4 个工具、2 个资源、2 个事件（`stability: host`） | 无。只新增 ID 与权限，不动既有语义 |
| `1.2.0` | 新增 `core.invoke` 纯计算调用门槛、`event.subscribe` 订阅权限和 Resource 可选只读 `read` 计划；对应 spec 包升至 1.1.0，Manifest 风险等级新增 `none` | 无。旧插件无需重签；使用新 action 或 `read` 的包需要支持 v1.2 的宿主 |

`1.1.0` 的能力由宿主自带并持久化，第三方可声明 `requires: org.insertall.plugins.tasks` 直接使用。
`1.2.0` 的 `core.invoke` 只适用于不含外部 Tool、Resource、HTTP 或其他工具依赖的纯计算 Recipe；
包含这些依赖时返回 `DECLARATIVE_CORE_INVOCATION_NOT_PURE`，不能用它代替数据读写权限。
Resource 的 `value` 与 `read` 互斥。`read` 每次读取时执行，计划进入 `planDigest`，复用既有权限、预算、取消和撤销语义；
只允许纯计算、模板和已声明的外部只读能力，禁止写副作用、HTTP、本包 Tool/Resource 调用。
声明 `coreApi: "1.0"` 的旧插件在 `1.2.0` 宿主上行为不变，无需重新签名。

## 必须升 Major 的变更

- 给已有 Step 增加必填字段。
- 改变表达式求值语义（例如字符串比较规则）。
- 改变权限判定顺序或默认值。
- 改变幂等键的生成规则。

## 插件的兼容声明

```json
{
  "coreApi": "1.0",
  "requires": [
    { "id": "org.insertall.runtime.declarative", "version": "^1.0.0" },
    { "id": "org.insertall.spec.notes", "version": "^1.0.0" }
  ]
}
```

- `coreApi` 用精确 `major.minor`，不要写 `^`。
- `requires` 的 `version` 用 SemVer 范围，只写你真正调用的包。
- 依赖示例插件（`org.insertall.plugins.*`）不保证跨版本稳定，长期依赖请等 M6 提升为规范包。

## 废弃流程

1. 宿主在 `capabilities.json` 标记 `deprecated: true` 与替代项。
2. 至少保留一个大版本，期间旧插件继续可装可跑。
3. 大版本升级时提供迁移说明与自动改写脚本（若有）。
