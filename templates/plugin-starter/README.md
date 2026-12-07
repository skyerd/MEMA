# 插件模板

这是一个 MEMA 声明式插件骨架，可直接通过 `plugin test`，也能单独安装并激活。

```bash
insertall plugin test .
insertall plugin identity .
insertall plugin pack . -o plugin-starter-0.1.0.iapkg
insertall plugin sign plugin-starter-0.1.0.iapkg --key .mema/identity.json
```

- `manifest.json`：身份、权限、能力声明、UI 贡献
- `plugin.json`：工具步骤（只允许白名单表达式，不允许代码）
- `templates/`：`prompt.render` 引用的纯文本模板
- `.mema/`：本地密钥，不要提交、不要交付

模板是零外部依赖的纯计算插件。要读写笔记、通知等宿主能力时：
1. 在 `manifest.permissions` 声明对应 action；
2. 在 `requires` 加上提供该能力的包；
3. 在 `plugin.json` 用 `resource.read` / `tool.invoke` 引用它。

契约见 `contracts/v1/`。
