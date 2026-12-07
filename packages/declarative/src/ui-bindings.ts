/**
 * 文件名: ui-bindings.ts
 * 描述: 声明式 UI Slot 绑定；只允许声明式视图与调用 Manifest 声明 Tool 的动作，禁止脚本/DOM 注入。
 */

import type { Manifest, JsonValue } from "../../spec/src/types.js";
import { assertPlainJsonValue, isPlainObjectValue } from "./expression.js";
import { declarativeError } from "./errors.js";
import type { DeclarativeResourcePage } from "./resources.js";

export const DECLARATIVE_UI_ERROR_CODES = {
  UNDECLARED_TOOL: "DECLARATIVE_UI_UNDECLARED_TOOL",
  UNSAFE_CONTENT: "DECLARATIVE_UI_UNSAFE_CONTENT",
  UNSUPPORTED_VIEW: "DECLARATIVE_UI_UNSUPPORTED_VIEW",
  UNKNOWN_BINDING: "DECLARATIVE_UI_UNKNOWN_BINDING",
  UNKNOWN_ACTION: "DECLARATIVE_UI_UNKNOWN_ACTION",
  INVALID_ACTION_INPUT: "DECLARATIVE_UI_INVALID_ACTION_INPUT"
} as const;

const DEFAULT_SLOTS = ["org.insertall.ui.sidebar@1", "org.insertall.ui.feed@1"] as const;

const FORBIDDEN_KEYS = new Set([
  "script",
  "scripts",
  "html",
  "innerhtml",
  "outerhtml",
  "dom",
  "srcdoc",
  "javascript"
]);

const FORBIDDEN_KEY_PATTERN = /^on[a-z]/i;
const FORBIDDEN_STRING_PATTERN = /<script|javascript:/i;

export interface DeclarativeUiQueryPort {
  query(resourceId: string, query?: { offset?: number; limit?: number }): Promise<DeclarativeResourcePage>;
}

export interface DeclarativeUiFormField {
  readonly name: string;
  readonly label: string;
  readonly type: string;
  readonly required: boolean;
}

export interface DeclarativeUiActionBinding {
  readonly id: string;
  readonly kind: "tool";
  /** 参考宿主渲染用：原文动作类型，仅允许 prompt-form / tool。 */
  readonly presentation: "prompt-form" | "tool";
  readonly label: string;
  readonly toolId: string;
  readonly fields: readonly DeclarativeUiFormField[];
}

export type DeclarativeUiViewBinding =
  | {
      readonly kind: "resource-list";
      readonly resourceId: string;
      readonly emptyTitle?: string;
      readonly emptyText?: string;
      readonly item?: JsonValue;
    }
  | { readonly kind: "text"; readonly text: string };

export interface DeclarativeUiSlotBinding {
  readonly bindingId: string;
  readonly packageId: string;
  readonly slotId: string;
  readonly contributionId: string;
  readonly title: string;
  readonly view: DeclarativeUiViewBinding;
  readonly actions: readonly DeclarativeUiActionBinding[];
}

export interface DeclarativeUiBinderOptions {
  readonly manifest: Manifest;
  readonly resources: DeclarativeUiQueryPort;
  /** 允许被动作调用的 Tool：默认为该 Manifest provides.tools。 */
  readonly declaredToolIds?: readonly string[];
  /** 已知 Resource 集合；提供时校验 resource-list 的 resource 必须存在。 */
  readonly knownResourceIds?: readonly string[];
  readonly slots?: readonly string[];
}

/**
 * 声明式 UI 绑定器。
 * - 复用现有声明式 UI Slot（sidebar/feed contribution）；
 * - 只接受纯数据视图与 prompt-form/tool 动作；
 * - 动作只能指向 Manifest 声明的 Tool，渲染阶段不执行任何脚本。
 */
export class DeclarativeUiBinder {
  private readonly bindings = new Map<string, DeclarativeUiSlotBinding>();
  private readonly resources: DeclarativeUiQueryPort;
  private readonly declaredToolIds: ReadonlySet<string>;
  private readonly knownResourceIds?: ReadonlySet<string>;

  constructor(options: DeclarativeUiBinderOptions) {
    this.resources = options.resources;
    this.declaredToolIds = new Set(
      options.declaredToolIds ?? (options.manifest.provides?.tools ?? []).map((tool) => tool.id)
    );
    this.knownResourceIds = options.knownResourceIds
      ? new Set(options.knownResourceIds)
      : undefined;
    const slots = options.slots ?? DEFAULT_SLOTS;
    this.collect(options.manifest, new Set(slots));
  }

  list(): DeclarativeUiSlotBinding[] {
    return [...this.bindings.values()].sort((left, right) =>
      left.bindingId.localeCompare(right.bindingId)
    );
  }

  get(bindingId: string): DeclarativeUiSlotBinding | undefined {
    return this.bindings.get(bindingId);
  }

  /** 通过 Resource 为 resource-list 视图取数；UI 不直接接触宿主对象。 */
  async renderList(
    bindingId: string,
    query: { offset?: number; limit?: number } = {}
  ): Promise<DeclarativeResourcePage> {
    const binding = this.requireBinding(bindingId);
    if (binding.view.kind !== "resource-list") {
      throw declarativeError(
        DECLARATIVE_UI_ERROR_CODES.UNSUPPORTED_VIEW,
        `Binding ${bindingId} is not a resource-list view`,
        "#/ui",
        { bindingId, kind: binding.view.kind }
      );
    }
    return this.resources.query(binding.view.resourceId, query);
  }

  /**
   * 构造动作调用请求：只返回声明 Tool 与其输入，绝不执行。
   * 参考宿主据此走标准 Tool 调用通道。
   */
  buildAction(
    bindingId: string,
    actionId: string,
    values: JsonValue
  ): { toolId: string; input: JsonValue } {
    const binding = this.requireBinding(bindingId);
    const action = binding.actions.find((item) => item.id === actionId);
    if (!action) {
      throw declarativeError(
        DECLARATIVE_UI_ERROR_CODES.UNKNOWN_ACTION,
        `Unknown action ${actionId} on binding ${bindingId}`,
        "#/ui",
        { bindingId, actionId }
      );
    }
    if (!this.declaredToolIds.has(action.toolId)) {
      throw declarativeError(
        DECLARATIVE_UI_ERROR_CODES.UNDECLARED_TOOL,
        `UI action references undeclared tool ${action.toolId}`,
        "#/ui",
        { bindingId, actionId, toolId: action.toolId }
      );
    }
    let input: JsonValue;
    try {
      input = assertPlainJsonValue(values, "ui/action/input");
    } catch (error) {
      throw declarativeError(
        DECLARATIVE_UI_ERROR_CODES.INVALID_ACTION_INPUT,
        "UI action input must be plain JSON",
        "#/ui",
        { bindingId, actionId, cause: error instanceof Error ? error.message : String(error) }
      );
    }
    if (!isPlainObjectValue(input)) {
      throw declarativeError(
        DECLARATIVE_UI_ERROR_CODES.INVALID_ACTION_INPUT,
        "UI action input must be an object",
        "#/ui",
        { bindingId, actionId }
      );
    }
    return { toolId: action.toolId, input };
  }

  private collect(manifest: Manifest, slots: ReadonlySet<string>): void {
    for (const [slotKey, contributions] of Object.entries(manifest.contributes ?? {})) {
      if (!slots.has(slotKey)) continue;
      const slotId = slotKey.split("@")[0] ?? slotKey;
      for (const contribution of contributions) {
        this.assertSafeContent(contribution.value, `#/contributes/${slotKey}/${contribution.id}`);
        const value = isPlainObjectValue(contribution.value) ? contribution.value : {};
        const view = this.parseView(value["view"], slotKey, contribution.id);
        const actions = this.parseActions(value["actions"], slotKey, contribution.id);
        const bindingId = `${manifest.id}/${slotId}/${contribution.id}`;
        this.bindings.set(bindingId, {
          bindingId,
          packageId: manifest.id,
          slotId,
          contributionId: contribution.id,
          title: typeof value["title"] === "string" ? value["title"] : contribution.id,
          view,
          actions
        });
      }
    }
  }

  private parseView(
    raw: unknown,
    slotKey: string,
    contributionId: string
  ): DeclarativeUiViewBinding {
    if (!isPlainObjectValue(raw)) {
      return { kind: "text", text: "" };
    }
    const kind = raw["kind"];
    if (kind === "resource-list") {
      if (typeof raw["resource"] !== "string" || raw["resource"].length === 0) {
        throw declarativeError(
          DECLARATIVE_UI_ERROR_CODES.UNSUPPORTED_VIEW,
          "resource-list view requires a resource id",
          "#/ui",
          { slotKey, contributionId }
        );
      }
      const resourceId = raw["resource"];
      if (this.knownResourceIds && !this.knownResourceIds.has(resourceId)) {
        throw declarativeError(
          "DECLARATIVE_UI_UNKNOWN_RESOURCE",
          `resource-list references unknown resource ${resourceId}`,
          "#/ui",
          { slotKey, contributionId, resourceId }
        );
      }
      const view: {
        kind: "resource-list";
        resourceId: string;
        emptyTitle?: string;
        emptyText?: string;
        item?: JsonValue;
      } = { kind: "resource-list", resourceId };
      if (typeof raw["emptyTitle"] === "string") view.emptyTitle = raw["emptyTitle"];
      if (typeof raw["emptyText"] === "string") view.emptyText = raw["emptyText"];
      if (raw["item"] !== undefined && isPlainObjectValue(raw["item"])) {
        view.item = assertPlainJsonValue(raw["item"], "ui/view/item");
      }
      return view;
    }
    if (kind === "text") {
      return { kind: "text", text: typeof raw["text"] === "string" ? raw["text"] : "" };
    }
    throw declarativeError(
      DECLARATIVE_UI_ERROR_CODES.UNSUPPORTED_VIEW,
      `Unsupported UI view kind ${String(kind)}`,
      "#/ui",
      { slotKey, contributionId, kind: String(kind) }
    );
  }

  private parseActions(
    raw: unknown,
    slotKey: string,
    contributionId: string
  ): DeclarativeUiActionBinding[] {
    if (!Array.isArray(raw)) return [];
    const actions: DeclarativeUiActionBinding[] = [];
    for (const item of raw) {
      if (!isPlainObjectValue(item)) continue;
      const presentation = item["kind"];
      if (presentation !== "prompt-form" && presentation !== "tool") {
        throw declarativeError(
          DECLARATIVE_UI_ERROR_CODES.UNSUPPORTED_VIEW,
          `Unsupported UI action kind ${String(presentation)}`,
          "#/ui",
          { slotKey, contributionId, kind: String(presentation) }
        );
      }
      const toolId = item["tool"];
      if (typeof toolId !== "string" || toolId.length === 0) {
        throw declarativeError(
          DECLARATIVE_UI_ERROR_CODES.UNDECLARED_TOOL,
          "UI action must reference a Tool",
          "#/ui",
          { slotKey, contributionId }
        );
      }
      if (!this.declaredToolIds.has(toolId)) {
        throw declarativeError(
          DECLARATIVE_UI_ERROR_CODES.UNDECLARED_TOOL,
          `UI action references undeclared tool ${toolId}`,
          "#/ui",
          { slotKey, contributionId, toolId }
        );
      }
      const id =
        typeof item["id"] === "string" && item["id"].length > 0
          ? item["id"]
          : `${contributionId}:${toolId}`;
      actions.push({
        id,
        kind: "tool",
        presentation,
        label: typeof item["label"] === "string" ? item["label"] : toolId,
        toolId,
        fields: this.parseFields(item["fields"], slotKey, contributionId)
      });
    }
    return actions;
  }

  private parseFields(
    raw: unknown,
    slotKey: string,
    contributionId: string
  ): DeclarativeUiFormField[] {
    if (!Array.isArray(raw)) return [];
    const fields: DeclarativeUiFormField[] = [];
    for (const item of raw) {
      if (!isPlainObjectValue(item)) continue;
      const name = item["name"];
      if (typeof name !== "string" || name.length === 0) continue;
      fields.push({
        name,
        label: typeof item["label"] === "string" ? item["label"] : name,
        type: typeof item["type"] === "string" ? item["type"] : "text",
        required: item["required"] === true
      });
    }
    return fields;
  }

  private requireBinding(bindingId: string): DeclarativeUiSlotBinding {
    const binding = this.bindings.get(bindingId);
    if (!binding) {
      throw declarativeError(
        DECLARATIVE_UI_ERROR_CODES.UNKNOWN_BINDING,
        `Unknown UI binding ${bindingId}`,
        "#/ui",
        { bindingId }
      );
    }
    return binding;
  }

  private assertSafeContent(value: unknown, path: string): void {
    const visit = (node: unknown, nodePath: string): void => {
      if (typeof node === "string") {
        if (FORBIDDEN_STRING_PATTERN.test(node)) {
          throw declarativeError(
            DECLARATIVE_UI_ERROR_CODES.UNSAFE_CONTENT,
            "UI contribution contains script-like content",
            "#/ui",
            { path: nodePath }
          );
        }
        return;
      }
      if (Array.isArray(node)) {
        node.forEach((item, index) => visit(item, `${nodePath}/${index}`));
        return;
      }
      if (!isPlainObjectValue(node)) return;
      for (const [key, child] of Object.entries(node)) {
        if (FORBIDDEN_KEYS.has(key.toLowerCase()) || FORBIDDEN_KEY_PATTERN.test(key)) {
          throw declarativeError(
            DECLARATIVE_UI_ERROR_CODES.UNSAFE_CONTENT,
            `UI contribution contains forbidden field ${key}`,
            "#/ui",
            { path: `${nodePath}/${key}`, key }
          );
        }
        visit(child, `${nodePath}/${key}`);
      }
    };
    visit(value, path);
  }
}
