# 安装根目录规范

> 这份文档回答一个问题：**用户装完 MEMA 之后，磁盘上应该长什么样，哪些能碰、哪些不能。**

插件生态要能持续长，前提是"别人的插件放哪里、用户怎么删"是固定的。
这份规范对内是安装器的落盘约定，对外是插件作者和最终用户的唯一口径。

适用范围：`install-package`、`plugin add`、`shell --installed`、界面上的插件导入/移除。
（`setup` 装应用那一层另有一套以 `workspace.json` 为准的布局，不在本文范围。）

## 目录结构

```
<root>/                              默认 ~/MEMA（Windows 为 %USERPROFILE%\MEMA）
├── README.txt                       目录说明书（首次创建，不覆盖用户的修改）
├── inbox/                           投放口
│   └── README.txt                   放什么、怎么装
├── plugins/                         已装插件的可读视图（派生）
│   └── <插件ID>/
│       ├── manifest.json            安装时的清单副本
│       └── INFO.txt                 身份、工具、权限、数据目录、卸载命令
├── data/                            插件私有数据
│   └── plugins/<插件ID>/            context.storage 落这里，卸载默认保留
├── packages/                        [勿改] 内容寻址存储
│   └── sha256/<hex>/{package.iapkg, contents/}
├── generations/                     [勿改] 每次安装/卸载一个代际快照
├── activation/                      [勿改] 代际的激活记录
├── transactions/                    [勿改] 安装事务日志（崩溃恢复）
├── locks/                           [勿改] 安装锁
├── CURRENT                          [勿改] 指向当前生效的代际
└── .mema/                           [勿改] 授权、信任、公钥、撤销列表、导入记录
    ├── permissions.json           持久 Grant（次数/期限/撤销/制品摘要）；Token 不落盘
    ├── verified-current/          重启时从签名归档重新生成的派生执行视图
    └── trust/{truststore.json, revocations/, releases/}
```

## 三条规则

**1. `plugins/` 是视图，不是真相。**

真相只有三处：`CURRENT`（哪一代生效）、`packages/sha256`（内容字节）、`.mema/trust`（信任谁）。
`plugins/<id>/` 由安装器在每次安装/移除后重建，整目录删掉不影响运行，下次安装或启动会重建。

所以：**删掉 `plugins/<id>` 不等于卸载。** 插件还在跑。必须用
`mema plugin remove <id>` 或界面上的"移除"。这条写进了每个 `INFO.txt`，
因为"以为删干净了、其实还在"比"没有这个目录"更糟。

**2. `inbox/` 是唯一的投放口。**

用户不需要知道 `packages/sha256/<hex>` 这种东西。把包丢进 `inbox/`，运行 `mema plugin add`：

```
<名字>.iapkg               包本体
<名字>.release.json        发布者签名
<名字>.truststore.json     该发布者的公钥（首次安装需要）
<名字>.revocations.json    该发布者的撤销列表（多数发布者要求）
```

同名配对的四个文件构成一个可安装单元。目录级 `truststore.json` / `revocations.json`
作为所有包的兜底，但**一个目录级 truststore 装不下多个发布者的公钥**——多发布者场景必须按包配对。

装完后 `inbox/` 里的文件可以删：内容已经进入 `packages/`。

**3. `data/` 是插件的数据，归用户。**

`context.storage` 按 `<root>/data/plugins/<插件ID>/` 隔离。卸载插件默认**保留**数据；
要连数据一起删，用 `mema plugin remove <id> --purge`。
默认保留是因为"卸载插件"和"删我的笔记"是两件事，合并成一个动作迟早会有人后悔。

## 为什么内部结构不能手改

| 目录 | 手改的后果 |
| --- | --- |
| `packages/sha256/<hex>/` | 目录名就是内容摘要，改一个字节 → 下次校验 `PACKAGE_DIGEST_MISMATCH`，该插件再也加载不了 |
| `generations/`、`CURRENT` | 两者必须互相一致；只改一个 → `GENERATION_CONFLICT` 或加载到不存在的代 |
| `.mema/trust/` | 信任面被改等于绕过验签；`releases/` 缺失会让"移除"报 `LIBRARY_ENTRY_INCOMPLETE` |
| `transactions/` | 中断的事务靠它回滚；删掉可能留下半装状态 |

想改插件内容，正确路径永远是：改源码 → 重新打包签名 → 重新安装。

## 命令速查

```bash
mema plugin add                    # 装 inbox/ 里所有包
mema plugin add ~/Downloads/x.iapkg  # 装单个包（同目录自动找 .release.json）
mema plugin list                   # 看已装了什么、在哪
mema plugin remove <id>            # 卸载，保留数据
mema plugin remove <id> --purge    # 卸载并删除 data/plugins/<id>
# 可以一直删到 0 个：空安装根仍是合法状态，宿主照常启动（只剩内置领域包）
mema shell --installed <root>      # 从安装根启动（插件管理页同样可用）
```

## 相关实现

- `apps/cli/src/workspace-layout.ts` —— 目录创建、README/INFO 生成、视图同步
- `apps/cli/src/plugin-kit/plugin-add.ts` —— inbox 扫描与文件配对
- `apps/cli/src/plugin-library.ts` —— 唯一的安装/移除实现（合并已有包、写 `releases/`、清 CAS）
- `apps/cli/src/plugin-kit/install-package.ts` —— 只是路径适配，内部走 `PluginLibrary.import`
