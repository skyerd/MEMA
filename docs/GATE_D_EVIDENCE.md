# Gate-D 证据：声明式插件渠道

日期：2026-12-03
任务卡：M2-D06 签名分发、Gate-D 与开源示例
设计依据：`docs/M2D_DECLARATIVE_RUNTIME.md`（第 11–13 节）

> 结论：**Gate-D = Go（仅限声明式渠道）**。
> Gate-D Go **不等于** Native/Worker Go。原生任意代码（M2-C06/C07）仍受 Linux 特权环境门禁约束，保持关闭。

## 1. 可重复测试入口

```bash
# 仅声明式 Gate-D 对抗矩阵（19 项，必须实际执行）
npx tsx --test tests/security-gate-declarative.test.ts

# 全量回归（M1/M2 基线 + 声明式）
npm run typecheck && npm test && npm run build && npm run demo
```

声明式 Gate-D 测试文件：`tests/security-gate-declarative.test.ts`。

## 2. 签名分发演示（verify-package / CLI）

仓库提供一组真实签名的声明式发布示例（公钥在信任库中，可直接验证）：

```bash
npm run cli -- verify-package \
  --release examples/releases/declarative-report-0.1.0.release.json \
  --artifact examples/artifacts/declarative-report-0.1.0.iapkg \
  --trust-store examples/truststores/declarative-publisher.trust.json \
  --revocation-list examples/revocations/declarative-main.revocations.json
```

预期输出 `valid: true`、`files` 仅含 `manifest.json` / `plugin.json` / `templates/report.txt`。
`examples/catalog.v2.json` 为同一发布的签名 Catalog v2 示例。

签名声明式包随后可经安装事务进入受限运行时：
`验证 → CAS → Generation → activation → Declarative Runtime`，全程不读取/执行包内任意代码
（`apps/cli/src/declarative-install.ts` 只读取 `plugin.json` 与 `templates/*`）。

## 3. Gate-D 对抗矩阵与覆盖

| Gate-D 关键项 | 覆盖用例（`security-gate-declarative.test.ts`） | 结果 |
| --- | --- | --- |
| 包内混入 JS/WASM/native/安装脚本 | 1. 混入 `.js/.mjs/.cjs/.wasm/.node/package.json 脚本` 全部拒绝 | 通过 |
| 合法声明式归档无代码 | 2. 示例归档通过安全解包 | 通过 |
| 两个完整示例均无任意代码 | 3. digest + report 仅声明式文件 | 通过 |
| `__proto__`/constructor/prototype 原型攻击 | 4. 原型键与危险变量路径被拒绝 | 通过 |
| 动态 Origin / 未声明 Event / 未知 Tool | 5. 动态 Origin、未注册事件、未知 Tool 拒绝 | 通过 |
| 权限过多 / 不足 | 6. 缺权限、严格模式多余权限拒绝 | 通过 |
| 未声明副作用 / 幂等缺失 | 7. side-effect 未声明、external 缺幂等拒绝 | 通过 |
| 输出 Schema 漂移 | 8. 静态输出与 outputSchema 不一致拒绝 | 通过 |
| 超时 / 取消 / 撤销 | 9–11. 超时、取消、撤销纪元变化停止 | 通过 |
| 事件队列洪峰有界 | 12. 队列满 `DECLARATIVE_TRIGGER_QUEUE_FULL`，不无限堆积 | 通过 |
| 同输入重复执行相同计划 | 13. planDigest 稳定、篡改检测失败 | 通过 |
| AI 生成负例 | 14. 动态 Origin/代码字段拒绝，签/发布/Native 全 false | 通过 |
| 签名→CAS→Generation→activation→Runtime | 15. 安装后激活并成功调用，卸载生效 | 通过 |
| verify-package 支持声明式 | 16. CLI 验证签名声明式归档返回文件清单 | 通过 |
| 制品摘要篡改 | 17. `PACKAGE_DIGEST_MISMATCH` | 通过 |
| 无任意代码执行入口 | 18. 解释器/编译器/执行器/触发器无 eval/new Function/动态 import | 通过 |
| 两个示例经独立 catalog/profile 运行 | 19. report + digest 装配、调用、UI 绑定 | 通过 |
| 表达式循环/递归/超深/超大数组与字符串 | 见 `tests/declarative-expression.test.ts`、`declarative-compiler.test.ts`、`declarative-executor.test.ts` 预算用例 | 通过 |
| 非幂等重放 / unknown / 敏感日志 | 见 `tests/declarative-side-effects.test.ts` | 通过 |
| Profile 依赖缺失 / 能力 Major 不兼容 | 见 `tests/resolver-v2.test.ts`、`declarative-compiler.test.ts` | 通过 |
| M1/M2 全量不回归 | `npm test` 全量通过（含 M1 Demo） | 通过 |

## 4. 渠道差异（不可混淆）

| 渠道 | 状态 | 说明 |
| --- | --- | --- |
| Declarative | **可发布（Gate-D Go）** | 无任意代码，只解释受限声明与模板；副作用经既有权限代理 |
| Remote Provider | 依赖 Provider 协议验收 | 外部信任域 |
| Curated Adapter | 依赖独立审核/签名 | 受信任审核代码 |
| Native/Worker Code | **关闭（未通过）** | 仍受 M2-C06/C07 与 hardened-os 门禁；Gate-D 不覆盖 |

## 5. 限制与剩余风险

- Gate-D 只证明“支持第三方声明式插件”，不宣称任意不可信代码安全。
- 声明式解释器自身仍需持续模糊测试与代码审计。
- 归档按扩展名与 ELF/magic 拒绝代码，未做内容级静态分析。
- schedule 为进程内闹钟，不承诺 hard realtime；模拟器不执行真实 Provider/网络。
- 未接真实硬件/Provider SDK；生产发布签名流程与密钥托管不在本卡范围。
- M2-C06/C07 原生路线仍为独立待办，声明式 Go 不能覆盖任意 JS/WASM、原生插件、旧宿主兼容或实时/机器人安全场景。
