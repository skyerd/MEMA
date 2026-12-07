/**
 * 文件名: scaffold.ts
 * 描述: 生成可直接通过 plugin test、也能单独安装激活的声明式插件骨架。
 *       模板刻意零外部依赖：只做纯计算，不读其他插件的资源，避免"装上了却激活失败"。
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { CoreError } from "../../../../packages/common/src/errors.js";

export interface ScaffoldResult {
  readonly directory: string;
  readonly id: string;
  readonly files: readonly string[];
}

function slug(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export async function scaffoldPlugin(options: {
  directory: string;
  publisher: string;
  name?: string;
  displayName?: string;
  force?: boolean;
}): Promise<ScaffoldResult> {
  const directory = resolve(options.directory);
  const shortName = slug(options.name ?? basename(directory));
  if (!shortName) {
    throw new CoreError("MISSING_ARGUMENT", "Plugin name is empty after normalization", {
      directory
    });
  }
  const id = `${options.publisher}.plugins.${shortName}`;

  const manifestPath = join(directory, "manifest.json");
  if (!options.force) {
    const existing = await readFile(manifestPath, "utf8").catch(() => undefined);
    if (existing) {
      throw new CoreError("SCAFFOLD_EXISTS", `Directory already has manifest.json: ${directory}`, {
        path: manifestPath
      });
    }
  }

  const manifest = {
    schemaVersion: 1,
    id,
    version: "0.1.0",
    kind: "plugin",
    publisher: options.publisher,
    coreApi: "1.0",
    displayName: options.displayName ?? shortName,
    description: "由 MEMA 插件模板生成，请修改为实际用途。",
    requires: [
      { id: "org.insertall.runtime.declarative", version: "^1.0.0" },
      { id: "org.insertall.spec.ui", version: "^1.0.0" }
    ],
    runtime: { id: "org.insertall.runtime.declarative", version: "^1.0.0" },
    entry: { module: "plugin.json", format: "insertall-declarative-v1" },
    permissions: [],
    provides: {
      tools: [
        {
          id: `${id}.greet`,
          capabilityApi: "1.0",
          permission: "core.invoke",
          interaction: "interactive",
          sideEffect: "none",
          idempotent: true,
          description: "纯计算示例：根据输入返回问候语，不读写任何外部资源"
        }
      ],
      resources: [],
      events: []
    },
    contributes: {
      "org.insertall.ui.feed@1": [
        {
          id: "greet",
          priority: 50,
          value: {
            title: "示例卡片",
            view: { kind: "text", text: "点击下方按钮运行模板自带的示例工具。" },
            actions: [
              {
                kind: "prompt-form",
                id: "run",
                label: "运行",
                tool: `${id}.greet`,
                fields: [
                  {
                    name: "name",
                    label: "你的名字",
                    type: "text",
                    required: true
                  }
                ]
              }
            ]
          }
        }
      ]
    }
  };

  const plugin = {
    schemaVersion: 1,
    tools: {
      [`${id}.greet`]: {
        inputSchema: {
          type: "object",
          properties: { name: { type: "string" } },
          required: ["name"],
          additionalProperties: false
        },
        outputSchema: {
          type: "object",
          properties: { message: { type: "string" } },
          required: ["message"],
          additionalProperties: false
        },
        steps: [
          {
            id: "message",
            kind: "transform",
            expression: {
              op: "concat",
              args: ["Hello, ", { var: "$input.name" }]
            }
          }
        ],
        output: { object: { message: { var: "$steps.message" } } },
        timeoutMs: 1000
      }
    },
    resources: {}
  };

  const readme = `# ${options.displayName ?? shortName}

这是一个 MEMA 声明式插件骨架，可直接通过 \`plugin test\`，也能单独安装并激活。

\`\`\`bash
insertall plugin test .
insertall plugin identity .
insertall plugin pack . -o ${shortName}-0.1.0.iapkg
insertall plugin sign ${shortName}-0.1.0.iapkg --key .mema/identity.json
\`\`\`

- \`manifest.json\`：身份、权限、能力声明、UI 贡献
- \`plugin.json\`：工具步骤（只允许白名单表达式，不允许代码）
- \`templates/\`：\`prompt.render\` 引用的纯文本模板
- \`.mema/\`：本地密钥，不要提交、不要交付

模板是零外部依赖的纯计算插件。要读写笔记、通知等宿主能力时：
1. 在 \`manifest.permissions\` 声明对应 action；
2. 在 \`requires\` 加上提供该能力的包；
3. 在 \`plugin.json\` 用 \`resource.read\` / \`tool.invoke\` 引用它。

契约见 \`contracts/v1/\`。
`;

  await mkdir(join(directory, "templates"), { recursive: true });
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  await writeFile(join(directory, "plugin.json"), `${JSON.stringify(plugin, null, 2)}\n`, "utf8");
  await writeFile(join(directory, "templates", "example.txt"), "示例模板，可删除。\n", "utf8");
  await writeFile(join(directory, "README.md"), readme, "utf8");
  await writeFile(
    join(directory, ".gitignore"),
    [".mema/", "*.iapkg", "*.release.json", "node_modules/", ""].join("\n"),
    "utf8"
  );

  return {
    directory,
    id,
    files: ["manifest.json", "plugin.json", "templates/example.txt", "README.md", ".gitignore"]
  };
}
