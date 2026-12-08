# 已知边界

这份文档只描述当前可验证的限制与对应替代方案。设计稿、历史进度和未执行的生产验收不在这里冒充能力。

## 执行与分发

| 边界 | 当前行为 | 替代路径 |
| --- | --- | --- |
| Native / Worker 任意代码 | 默认关闭，安装和归档入口失败关闭 | 使用声明式 JSON + 模板 |
| 远程市场、账号与密钥托管 | 未实现 | 本地签名包 + TrustStore + RevocationList |
| 真实 Provider、设备与旧宿主兼容 | 没有真实环境验收 | 使用模块级适配器和显式 Not Run 证据 |
| 硬实时、持久闹钟、崩溃任务续跑 | 不提供 | 当前 Trigger 仅是进程内调度 |
| Windows 原生运行 | 按路线 A 明确不支持：Local API 依赖 Unix socket，POSIX 权限位与目录 fsync 语义不同 | 使用 WSL2 或 Linux；`MEMA.cmd` 仅提供 demo 启动壳，`desktop/` 向导是未打包签名的 Electron 演示入口 |

## 声明式资源

`resources.<id>.value` 保持静态。动态数据使用显式 `read` 计划：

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

`value` 与 `read` 互斥。每次读取重新求值，计划进入 `planDigest`，输入输出、权限、撤销、超时和字节预算均由同一运行时执行。
首版 `read` 只允许纯计算、模板和已声明的外部只读能力；禁止写/外部副作用、HTTP、本包 Tool/Resource 调用。违规分别返回 `DECLARATIVE_RESOURCE_READ_ONLY` 或 `DECLARATIVE_RESOURCE_READ_INVALID`。

## 存储与迁移

- `context.storage` 只供宿主内置/受信任本地插件使用，不向声明式第三方暴露任意文件接口。
- 每值最大 1 MiB；每插件默认最多 16 MiB 逻辑字节和 1024 个键。
- 超限抛出 `STORAGE_QUOTA_EXCEEDED`，拒绝写入，不驱逐、不截断；读取、删除和严格缩量覆盖仍可用。
- 内置 Memory/File 存储提供 `usage()`，返回当前字节、键数和上限。
- 文件写入串行、原子并带文件/目录同步。损坏 JSON 返回 `STORAGE_VALUE_CORRUPT`，不会当成空库覆盖。
- 数据迁移由声明该数据的领域插件实现；任务域使用显式 v0→v1 纯迁移链。Core 不猜业务字段。
- 当前只支持单进程写者。多进程共享同一数据根或授权文件需要额外的跨进程锁与合并协议，当前不提供。

## 权限与撤销

- 最终权限仍受 Manifest 请求、宿主授权和实际调用范围约束。
- 安装确认产生的 Grant 绑定精确制品摘要；次数、期限、撤销状态在安装根 `.mema/permissions.json` 中持久化。
- Token 不持久化，重启后重新签发；已消耗次数不会因重启恢复。
- 授权状态损坏或写盘失败会失败关闭；多进程同时写授权状态不受支持。
- 撤销列表按 `(listId, issuerKeyId)` 区分发布者；重启会重新验证签名、撤销和激活记录。
- 已分派但失联的外部副作用返回 `OPERATION_OUTCOME_UNKNOWN`，不自动重试，不承诺 exactly-once。
- 停用会停止新调用并协作取消在途计划；不协作 Provider 的底层操作可能继续，不能据此宣称外部副作用已撤销。

## 参考 Shell 与生命周期

- Shell 只绑定回环地址，校验 Host、绝对请求 URI、同源 Origin、Fetch Metadata、严格 JSON 和每启动 CSRF 令牌。
- 它不是多用户服务、公网服务或 OS 安全沙箱；managed 配置不能直写插件库。
- 插件导入、升级和移除后当前仍需重启宿主，以新 Kernel 恢复；没有热加载承诺。
- 笔记和通知仍是 `stability: example`；长期插件只应依赖 `stability: host` 的能力。

## 验证口径

CI 配置存在不代表远端已经执行。浏览器矩阵、真实硬件、生产 OS 隔离、真实 Provider、故障注入全覆盖和性能门禁若没有实际输出，一律是 Not Run。

2026-12-07 的 Windows 原生全量回归为 437 项中通过 427、跳过 10（Unix socket 正向用例）、失败 0。目录 fsync 在 Windows 改为跳过，POSIX 权限位与 symlink 断言只在 POSIX 生效。按路线 A，目标平台是 Linux/WSL2；Windows 原生 Local API 与 POSIX 权限语义明确不支持，不是待修缺陷。Ubuntu 24.04 CI 已于 2026-12-07 实际通过（437/437，提交 `3039566`，Run https://github.com/skyerd/MEMA/actions/runs/47856787006）；`main` 已启用必填检查 `verify`。
