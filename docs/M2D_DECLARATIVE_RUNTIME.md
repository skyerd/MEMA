# M2-D：声明式插件运行时与新的生态启动路线

> 状态：新路线冻结设计。目标不是绕过安全设计，而是把“任意代码执行”从第三方插件首发条件中移除。原生/Worker 代码仍受原 M2 信任与 hardened 门禁约束。

## 1. 为什么改变路线

旧路线的隐含前提是：先有可抵御任意恶意原生代码的 OS 沙箱，才开放第三方插件生态。

这使生态启动依赖 Rust 工具链、root、namespace、cgroup v2、cgroup.kill、seccomp 和 systemd 整组清理。当前环境不具备这些条件，因此 M2-C06/C07 无法被真实验证。

但大量目标功能并不需要第三方任意代码：

- OpenAPI/MCP 能力接入；
- 定时或事件触发的工作流；
- 数据读取、字段映射和模板渲染；
- AI 总结、通知、日程和知识管理；
- 声明式页面、表单、列表和侧栏；
- 已有能力的筛选、组合和权限包装。

因此新的首发路线是：

> **默认第三方插件包不包含任意可执行代码。核心直接解释受限声明，插件只能通过公共能力和 IO 代理产生副作用。**

任意代码执行仍然可以存在，但属于独立的受信任或 hardened 渠道，不再阻塞声明式生态。

## 2. 四条发布渠道

| 渠道 | 内容 | 信任模型 | 开放条件 |
| --- | --- | --- | --- |
| Declarative | Manifest、Recipe、Schema、模板、声明式 UI | 无任意代码；静态图和权限门 | Gate-D |
| Remote Provider | 外部 MCP/HTTP/API 或用户已有宿主 | 外部信任域，受限凭证和出口代理 | Provider 协议验收 |
| Curated Adapter | 官方审核的解析器、协议或原生适配器 | 受信任审核代码，不是普通第三方 | 审核、签名和回滚 |
| Native/Worker Code | 本地任意 JS/原生插件 | 当前仅 Legacy/开发信任；未来 hardened-os | 原 M2-C06/C07 与发布门禁 |

Gate-D 通过只能宣称“支持声明式第三方插件”，不能宣称“支持任意不可信代码”。

## 3. 与现有实现的关系

复用：

- M1/M2 的 Manifest、Profile、Catalog、Lockfile 和命名空间；
- 包签名、摘要、TrustStore、RevocationList 和 CAS；
- Generation/Journal 和安装事务；
- PermissionBroker、短期令牌、撤销纪元和审计；
- Tool/Resource/Event/Task、UI Slot 和参考宿主；
- Host Admin、AI Dev、Provider API 和 Compat 准入门；
- 现有 185 项测试基线。

不依赖：

- Rust 工具链；
- root 或 cgroup；
- 原生 IPC shim；
- Worker 子进程；
- 动态 `import()`；
- Node `vm`、`eval`、`new Function`；
- 原生 addon 或包安装脚本。

Declarative Runtime 是 Host 内部的受限解释器/图执行器，不是一个“隐藏代码的伪沙箱”。

## 4. 包模型

### 4.1 包内容

声明式插件包只允许：

```text
manifest.json
plugin.json
schemas/*.json
templates/*
docs/*
```

不允许：

```text
.js / .mjs / .cjs / .node / .wasm
可执行文件 / 原生动态库
package.json 生命周期脚本
自定义 Loader / 安装器
符号链接 / 绝对路径 / 路径穿越
未声明的额外执行入口
```

### 4.2 Runtime 与入口

```json
{
  "runtime": {
    "id": "org.insertall.runtime.declarative",
    "version": "^1.0.0"
  },
  "entry": {
    "module": "plugin.json",
    "format": "insertall-declarative-v1"
  }
}
```

说明：

- 包仍然是 `kind: plugin`，但 runtime 决定它没有任意代码；
- M1 `runtime.local` 语义不变；
- `plugin.json` 是能力图，不是 JavaScript；
- 包仍可声明 Tool、Resource、Event、Prompt 和 UI Slot；
- Managed 归档验证器看到 declarative runtime 时，禁止所有代码文件，不得按 JS 入口规则放行。

### 4.3 声明式插件示例

```json
{
  "schemaVersion": 1,
  "id": "org.example.plugins.daily-digest",
  "version": "0.1.0",
  "kind": "plugin",
  "publisher": "org.example",
  "coreApi": "1.0",
  "runtime": {
    "id": "org.insertall.runtime.declarative",
    "version": "^1.0.0"
  },
  "entry": {
    "module": "plugin.json",
    "format": "insertall-declarative-v1"
  },
  "permissions": [
    {
      "action": "notes.read",
      "resource": "workspace/notes/**",
      "reason": "读取需要汇总的笔记"
    },
    {
      "action": "ai.generate",
      "resource": "model/summary",
      "reason": "生成摘要"
    },
    {
      "action": "notification.write",
      "resource": "notification/inbox",
      "reason": "向用户发送摘要"
    }
  ],
  "provides": {
    "tools": [
      {
        "id": "org.example.plugins.daily-digest.run",
        "capabilityApi": "1.0",
        "permission": "notes.read",
        "interaction": "long-running",
        "sideEffect": "external",
        "idempotent": false
      }
    ]
  }
}
```

`plugin.json` 引用该 Tool 的 Recipe。所有权限必须来自实际能力图，不能只写在 Manifest 而不被使用。

## 5. 声明式执行语言

### 5.1 顶层结构

```ts
interface DeclarativePlugin {
  schemaVersion: 1;
  tools: Record<string, DeclarativeTool>;
  resources?: Record<string, DeclarativeResource>;
  triggers?: DeclarativeTrigger[];
}

interface DeclarativeTool {
  inputSchema: JsonSchema;
  outputSchema: JsonSchema;
  steps: Step[];
  output: Expression;
  timeoutMs?: number;
  idempotency?: "required" | "forbidden";
}

type Step =
  | { id: string; kind: "const"; value: JsonValue }
  | { id: string; kind: "tool.invoke"; toolId: string; input: Expression }
  | { id: string; kind: "resource.read"; resourceId: string; resource: Expression }
  | { id: string; kind: "http.request"; origin: string; pathAndQuery: Expression; method: string }
  | { id: string; kind: "transform"; expression: Expression }
  | { id: string; kind: "prompt.render"; template: string; vars: Record<string, Expression> }
  | { id: string; kind: "if"; when: Expression; then: Step[]; else?: Step[] }
  | { id: string; kind: "map"; over: Expression; as: string; steps: Step[] };
```

约束：

- 每个步骤输出通过 `$steps.<id>` 访问；
- 不允许任意属性遍历，不允许 `__proto__`、`prototype`、`constructor`；
- 没有 while、递归、动态 import、动态工具名或用户输入直接成为代码；
- `toolId/resourceId/origin` 必须是静态字符串，不能由输入拼接；
- 允许动态 path/resource，但必须再经过资源规范化和代理权限检查；
- 所有步骤有显式输入输出类型；
- `map` 只处理数组，默认最多 100 项；
- `if` 不改变静态能力闭包，两个分支的依赖都在编译期纳入；
- 外部副作用步骤必须显式标注，不能使用隐式全局网络/时间/随机源。

### 5.2 表达式子集

采用白名单解释器，不调用 JavaScript eval：

```text
$input / $steps / $context / $event
var、literal、get
eq/ne/lt/le/gt/ge
and/or/not
add/subtract/multiply/divide/modulo
concat/split/trim/lower/upper
length/first/last
coalesce
object/array 构造
```

禁止：

- 任意函数调用；
- JavaScript 属性 getter；
- 原型链访问；
- 正则 DoS（首版不提供正则）；
- 非有限数；
- 大整数导致精度或资源失控；
- 代码字符串求值。

### 5.3 默认预算

| 项目 | 默认上限 |
| --- | --- |
| 单 Recipe 静态步骤数 | 32 |
| `if` 嵌套 | 8 |
| `map` 项数 | 100 |
| 表达式嵌套 | 16 |
| 单次执行步数 | 128（含 map 展开） |
| 默认执行超时 | 5 秒 |
| 单次输出 | 64 KiB |
| 单个外部响应 | 由 NetworkProxy 限制，默认不超过 8 MiB |
| 并发执行 | 由 Host Scheduler 和 Profile 限制 |

所有预算取 Profile/Profile 策略与插件请求中的较小值，插件不能提高上限。

## 6. 编译与权限推导

### 6.1 静态编译

安装或激活前把声明编译成不可变执行计划：

```text
解析 Schema
→ 校验步骤 ID 唯一与依赖引用
→ 构建 Tool/Resource/Event/HTTP/UI 依赖图
→ 检查 Core API、能力 API 和特性版本
→ 推导所需权限与资源范围
→ 检查副作用和幂等声明
→ 计算 planDigest
→ 生成模拟输入/输出夹具
```

### 6.2 权限推导

```text
声明权限集合 = 实际计划所需权限集合
```

如果声明少于计划需要，拒绝激活；声明多于计划需要，提示收窄或拒绝，取决于 Profile 严格模式。

每个计划绑定：

```text
planDigest + packageDigest + generation
+ 调用方身份 + 允许的动作/资源/约束 + 撤销纪元
```

运行中不能根据数据动态改变 Tool ID、Origin、事件主题或权限。

### 6.3 失败即关闭

以下任一情况拒绝：

- 未安装所需能力；
- 能力版本不兼容；
- 权限范围不能推导或相互冲突；
- 引用了不存在或受限的事件；
- 未声明副作用却调用写/网络/设备能力；
- 非幂等副作用缺少 idempotencyKey；
- 输出不符合 outputSchema；
- 计划摘要与 Lockfile 不一致。

## 7. 执行、取消与幂等

### 7.1 执行流程

```text
Host 创建调用上下文
→ 校验计划、实例、权限和撤销纪元
→ Scheduler 入队
→ 执行器逐步求值
→ 每个副作用前重新校验权限/epoch/idempotency
→ 校验输出 Schema
→ 返回结果或结构化错误
```

### 7.2 取消和超时

- 取消在当前步骤完成后停止进入下一步；
- 已分派外部副作用不能伪报已取消；
- 超时返回 `DECLARATIVE_EXECUTION_TIMEOUT`；
- 已发送网络写/设备命令结果未知时，保留 `OPERATION_OUTCOME_UNKNOWN`；
- 不自动重试非幂等步骤；
- 每个步骤日志不记录敏感输入输出。

### 7.3 副作用幂等

- Tool、HTTP 写和设备命令必须生成或传入 idempotencyKey；
- 默认键：
  ```text
  planDigest + invocationId + stepId
  ```
- 同一 invocation 内重试不会生成新物理动作；
- 新 invocation 默认是新动作，需要新的授权/确认；
- 幂等键复用不同请求摘要必须拒绝；
- 执行器不将超时自动解释为“未执行”。

## 8. 事件与定时触发

```ts
interface DeclarativeTrigger {
  id: string;
  kind: "event" | "schedule";
  event?: string;
  schedule?: string;
  filter?: Expression;
  tool: string;
  input: Expression;
  idempotencyKey: Expression;
  concurrency: "serial" | "latest" | "parallel";
  queueLimit: number;
}
```

规则：

- 事件必须是当前 Profile 已注册且插件获授权的精确主题；
- `schedule` 复用核心闹钟/任务语义，不提供实时保证；
- 每次触发生成 invocationId 和幂等键；
- 事件默认 `serial`，queueLimit 默认 128；
- 队列满有界拒绝，不无限堆积；
- `latest` 只保留最新待处理事件，但审计记录被合并数量；
- 撤销或卸载后不再接受新触发；
- 易失事件进程崩溃后可能丢失，不包装成 durable。

## 9. UI 与资源

- 继续使用声明式 UI Slot，不允许插件注入脚本；
- `resource-list`、表单和状态文本由参考宿主渲染；
- UI 动作只能调用 Manifest 中声明的 Tool；
- Resource 可以来自静态数据、计划查询或 Provider 代理；
- UI 数据获取通过 Resource，写操作通过 Tool；
- 插件不获得 DOM、Node、宿主绝对路径或其他插件对象；
- 授权提示不能由插件 UI 伪造。

## 10. AI 开发闭环

新的 AI 路径：

```text
一句需求
→ 搜索已有能力
→ 选择 Profile
→ 生成声明式插件与 Schema
→ 静态编译和权限推导
→ 模拟执行
→ 输出权限差异
→ 一致性测试
→ 打包并交由独立签名流程
```

AI 不需要编写内核、Worker、权限代码或 JavaScript 插件逻辑。AI 产物仍是不可信输入，必须经过：

- Schema；
- 静态图；
- 权限和副作用分析；
- 模拟运行；
- 负向测试；
- 独立发布审核。

AI 不得自动签名、自动上架、自动开启 Native 或获得生产凭证。

## 11. Gate-D 发布门禁

### 必须通过的对抗测试

- 包内混入 JS/WASM/native/安装脚本；
- `__proto__`、constructor、prototype 和 getter 类原型攻击；
- 表达式循环、递归、超深、超大数组和字符串；
- 动态 Tool ID、动态 Origin、动态权限或未声明事件；
- 越权 Resource、网络、设备和 Provider 调用；
- 非幂等副作用无幂等键、超时重放和 unknown 处理；
- 取消、超时、撤销、卸载和事件队列洪峰；
- Profile 依赖缺失、能力 Major 不兼容和计划摘要不一致；
- 输出 Schema 漂移和敏感数据日志泄露；
- 同一输入重复执行产生相同计划；
- M1/M2 全量测试不回归。

### Go 条件

- 所有声明式执行只经过能力代理；
- 无任意代码执行路径；
- 权限推导与实际调用一致；
- 所有执行有静态和动态预算；
- 取消、撤销、卸载不留下新工作；
- 示例插件和 AI 生成插件通过一致性测试；
- 文档明确只开放声明式插件，不宣称任意不可信代码安全。

Gate-D 与 M2-C11 的原生 OS 门禁独立；Gate-D Go 不等于 Native/Worker Go。

## 12. 限制与后续边界

声明式运行时不能替代所有插件：

- 自定义解析器、复杂算法和原生媒体处理需要 Curated Adapter；
- VS Code/Obsidian/Blender 旧插件不能仅靠 Recipe 兼容；
- 实时流和机器人急停仍属于独立 Realtime/安全规范包；
- 复杂状态机、循环和事务需要显式核心能力，不通过 DSL 隐式实现；
- 声明式解释器自身的实现漏洞仍需要模糊测试和代码审计。

目标不是让 DSL 变成另一门通用编程语言，而是覆盖大部分“已有能力的接入、转换和组合”。

## 13. 两条路线并行

```text
A. Declarative Runtime：现在制作，面向普通第三方生态
B. Hardened Native/Worker：等待 Linux 特权环境，面向任意本地代码
```

A 的发布不依赖 B；B 未完成时，A 仍只能发布声明式能力。Curated/Native 插件继续使用明确的全信任提示，不能混入 Declarative 渠道。
