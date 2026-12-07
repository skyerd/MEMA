# 协议核心 v1

本文定义当前实现所遵循的公共契约。`MUST` 表示实现和一致性测试必须遵守。

## 1. 对象类型

| 类型 | 职责 |
| --- | --- |
| `spec` | 定义权限、事件和扩展点，不直接提供业务功能 |
| `runtime` | 提供插件执行环境 |
| `adapter` | 连接外部协议或系统 |
| `plugin` | 提供 Tool、Resource、Event 和 UI 贡献 |
| `shell` | 参考宿主或定制宿主 |
| `workload` | 组件选择预设 |

Profile 描述期望组合，Lockfile 记录解析后的精确版本和依赖来源。

## 2. 版本轴

四条版本轴 MUST 分开使用：

| 字段 | 语义 |
| --- | --- |
| `schemaVersion` | Manifest 文件结构，当前为 `1` |
| `coreApi` | 插件与核心的协议版本，格式 `major.minor` |
| `version` | 包自身 SemVer |
| `capabilityApi` | 单能力接口版本，格式 `major.minor` |

规则：

- `coreApi` 不同 Major 不兼容；
- 能力 Major 编入能力标识，不同 Major 可以并存；
- Minor 只能增加可选字段、可选特性和新能力；
- Patch 不能改变可观察契约；
- 给已有能力增加必填字段、扩大默认权限或改变错误语义 MUST 升 Major；
- 包 `version` 不能用于推导接口兼容性；
- 激活时形成会话能力快照，运行中不得静默重协商。

当前核心只承载一个 `coreApi` Major。旧 Major 由 Compat Runtime 承接，不在同一核心内叠加。

## 3. Manifest

公共信封：

```json
{
  "schemaVersion": 1,
  "id": "org.example.plugin",
  "version": "1.0.0",
  "kind": "plugin",
  "publisher": "org.example",
  "coreApi": "1.0"
}
```

规则：

- 包 ID MUST 以 `publisher.` 开头；
- `plugin` MUST 声明 `runtime` 和 `entry.module`；
- `spec` MUST 声明 `defines`；
- 插件提供的 Tool、Resource、Event ID MUST 位于自身包 ID 命名空间内；
- `requires`、`optional` 和 `conflicts` 不允许重复；
- 未知普通字段拒绝；`x-` 元数据允许透传；
- Manifest 不内嵌自身签名或哈希，完整性由分发元数据和 Lockfile 记录。

## 4. 权限

权限五元组：

```text
action + resource + constraints + validity + delegation
```

授权结果：

```text
Manifest 请求 ∩ Profile 授予 ∩ 用户当次确认 = 最终权限
```

规则：

- 所有插件调用默认拒绝；
- 资源范围使用段级 `*` 和递归 `**`；
- 路径穿越、混合通配符和跨类型通配拒绝；
- 约束只能单调收窄；
- 插件只能获得不透明短期令牌；
- 令牌绑定主体、动作、资源、约束、有效期和撤销纪元；
- 委托只能继续收窄；
- 高风险操作默认逐次确认；
- 服务提供者的内部实现权限不自动传导给调用方；
- 代表调用方访问资源必须使用显式、受限的委托；
- 本地撤销提交后，新敏感操作立即拒绝；数据面和离线租约必须有界失效。

当前实现对宿主内部调用采用受信任主体模型，但插件调用仍必须通过授权和审计。Host Admin API 与 Plugin SDK 的物理权限分离尚未实现。

## 5. 命名空间与扩展点

- 包 ID、能力 ID、扩展点 ID 和贡献 ID 永不复用；
- 改名必须创建新 ID，旧 ID 进入废弃状态；
- 包版本内容不可变，同版本不同哈希拒绝；
- 扩展点由规范包声明，插件只提交贡献；
- 扩展点声明基数、冲突策略和能力版本；
- 贡献顺序由显式 `before` / `after`、优先级和稳定 ID 决定；
- 下载顺序、注册顺序和文件系统顺序 MUST NOT 影响结果；
- `single` 扩展点无显式选择时冲突必须报错，不能静默覆盖；
- 未知扩展点引用必须拒绝；
- 可选依赖使用受限条件表达式，不允许任意代码。

## 6. 基元边界

| 基元 | 允许 | 禁止 |
| --- | --- | --- |
| Tool | 计算、动作、副作用 | 冒充持续订阅 |
| Resource | 只读、可寻址、分页、快照 | 协议层写操作 |
| Prompt | 确定性、参数化模板 | 隐式 IO、自动执行模型或工具 |
| Event | 已发生事实通知 | RPC、命令总线 |
| UI Slot | 声明式界面贡献 | 直接访问核心对象或插件脚本 |

Task 是核心运行控制对象，不是第六类接入基元。长任务由 Tool 返回任务句柄，状态变化通过事件通知，高频进度通过 Resource 拉取。

Stream 是响应模式，Realtime 是独立规范包，Compat 是 Runtime/Adapter 类型。

事件必须区分：

- `volatile`：进程崩溃后允许丢失，只承诺活跃会话内投递；
- `durable`：通过持久日志提供保留期内至少一次投递。

当前实现只提供 `volatile` 内存事件。

## 7. 生命周期

插件运行状态：

```text
installed → active → inactive
         ↘ failed
```

规则：

- 必需依赖未激活时插件不能激活；
- 激活返回未声明的 Tool/Resource handler 必须失败；
- 激活失败必须清理订阅、任务和 handler；
- 停用必须释放事件订阅、取消任务并移除能力；
- 有反向依赖时不能卸载；
- 卸载撤销授权并移除注册项；
- 已撤销授权的审计记录可以保留，但不得继续授权。

安装事务 `resolved → verified → staged → committed` 和崩溃恢复尚未实现；当前启动器只解析本地 Catalog 并写 Lockfile。

## 8. 结构化诊断

所有公共错误 MUST 包含稳定错误码、消息、详情和可操作建议。示例：

```json
{
  "code": "DEPENDENCY_MISSING",
  "message": "Missing dependency org.example.spec",
  "details": {
    "packageId": "org.example.plugin",
    "range": "^1.0.0"
  },
  "actions": [
    {
      "action": "install_component",
      "packageId": "org.example.spec",
      "version": "^1.0.0"
    }
  ]
}
```

CLI、启动器和 AI 工具必须消费同一诊断结构。

## 9. 一致性测试

当前测试覆盖：

- 四条版本轴与 SemVer 范围；
- Manifest、Profile、Catalog 和命名空间；
- 权限默认拒绝、范围、约束、一次性、到期和撤销；
- 扩展点确定性排序与冲突；
- 依赖闭包和 Lockfile 可重复性；
- 插件生命周期和事件清理；
- 任务优先级、超时、取消和有界队列；
- UI 快照合并与端到端插件链路。
