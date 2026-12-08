# 参考宿主

参考宿主是开发者基板中的可替换部分，不是核心。它只监听 `127.0.0.1`，用于本地开发和展示。

## 启动

```bash
npm run shell
```

默认地址：`http://127.0.0.1:4173`

## Windows 启动器

在 Windows 上可直接双击仓库根目录的 `MEMA.cmd`，或执行：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\launch-windows.ps1
```

行为：

- 检查 Node.js `>= 22.11.0`；
- `node_modules` 缺失时执行 `npm ci`；
- 从 4173 起选择空闲回环端口；
- 启动 demo 模式参考宿主并打开默认浏览器；
- 关闭窗口或 Ctrl+C 时终止宿主进程树。

`-Check` 只做环境自检并输出端口，不启动服务；`-NoBrowser` 启动但不打开浏览器。
这是 Windows 演示/开发入口，不是 Windows 原生生产支持；Local API、命名管道与受管 Shell 仍只支持 Linux/WSL2。

## 桌面安装向导

`desktop/` 是 Electron 原生安装向导，复用 `apps/cli/src/setup-service.ts` 的 describe / probe / install / uninstall，并支持分阶段进度回调。`/setup.html` 继续作为零依赖参考 Web 入口，不是最终产品形态。

```bash
npm --prefix desktop install
npm run desktop
```

桌面向导有独立依赖，不进入根目录 `npm ci` 与 `npm run verify`；当前是开发/演示入口，尚未打包或签名。
安装完成后可在向导里查看已装插件与协议、打开目录、修复、重新安装和卸载（可保留 `data/`），并可启动参考工作台。使用者与开发者模式都可勾选运行组件；开发者模式还可选择协议与 Schema。启动的参考工作台当前使用仓库内示例 Profile，不读取 setup 安装的 `packages/`；安装包启动链仍在开发中。

## 设计边界

- Shell 不直接访问插件对象；
- Shell 通过 Core 的 Host API 读取 Resource 和调用 Tool；
- 页面视图来自 `ui.sidebar` 和 `ui.feed` 扩展点；
- 插件贡献只提供声明式视图描述，不注入脚本；
- 插件 UI 不能伪造 Core 授权界面；
- 高风险授权必须使用可信路径，不能依赖可替换 Shell。

## UI 贡献格式

侧边栏示例：

```json
{
  "title": "笔记",
  "icon": "note",
  "view": {
    "kind": "resource-list",
    "resource": "org.example.plugins.notes.list",
    "item": {
      "title": "title",
      "meta": "createdAt"
    }
  },
  "actions": [
    {
      "kind": "prompt-form",
      "label": "新建笔记",
      "tool": "org.example.plugins.notes.create",
      "fields": [
        {
          "name": "title",
          "label": "笔记标题",
          "type": "text",
          "required": true
        }
      ]
    }
  ]
}
```

当前参考宿主支持：

- `resource-list` 视图；
- 字符串字段和日期字段；
- `prompt-form` 操作；
- 文本输入；
- SSE 事件实时刷新。

这只是参考实现。定制宿主可以重写渲染方式，但必须继续遵守公共 UI Slot 和 Host API 契约。

## 本地 API

| 接口 | 方法 | 功能 |
| --- | --- | --- |
| `/api/bootstrap` | GET | Profile、包、能力、UI Slot |
| `/api/shell/session` | GET | 获取本次服务启动的 CSRF Token |
| `/api/resource` | GET | 通过 Core 读取 Resource |
| `/api/tool` | POST | 通过 Core 调用 Tool |
| `/api/events` | GET | SSE 事件流 |
| `/api/plugins` | GET | 已安装插件及详情 |
| `/api/plugins/prepare` | POST | 上传本地包并预检验签、权限和发布者 |
| `/api/plugins/import` | POST | 使用预检 Token 确认导入 |
| `/api/plugins/remove` | POST | 移除指定插件 |

页面应使用 `apps/shell/public/request.js` 的 `shellFetch`，不要自行拼写请求头。写请求必须满足：

- 请求 Host 和绝对 URI 指向实际回环服务，默认端口按 URL 规范处理；
- `Origin` 与当前服务精确同源，存在 `Sec-Fetch-Site` 时必须为 `same-origin`；
- JSON 写请求使用 `application/json`；
- 带 `/api/shell/session` 返回的 `x-mema-csrf`；服务重启后需重新获取。

服务不开放跨域访问，不绑定非回环地址，不接受任意资源路径。静态前端统一使用 ES Module，插件文本通过 DOM 文本节点渲染，不注入插件脚本。插件导入、升级和移除后需要重启宿主。

## 限制

参考宿主的开发配方仍使用受信任本地运行时，不构成安全沙箱。它不能部署为多用户服务，也不能替代生产授权与 OS 隔离。Managed 模式必须通过受管插件库接口，不能直写插件目录或库状态。最新管理页详情改动的浏览器矩阵为 Not Run。
