import { CoreError } from "../../common/src/errors.js";
import { capabilityApiCompatible, parseApiVersion, satisfies } from "../../common/src/semver.js";
import type {
  Contribution,
  EventDefinition,
  ExtensionPointDefinition,
  Manifest,
  PermissionDefinition,
  ResourceDefinition,
  ToolDefinition
} from "../../spec/src/types.js";

export interface ToolBinding {
  manifest: Manifest;
  definition: ToolDefinition;
}

export interface ResourceBinding {
  manifest: Manifest;
  definition: ResourceDefinition;
}

export interface EventBinding {
  manifest: Manifest;
  definition: EventDefinition;
}

export interface ResolvedContribution {
  packageId: string;
  packageVersion: string;
  definition: Contribution;
  stableId: string;
}

export interface ExtensionResolution {
  extensionPoint: ExtensionPointDefinition;
  contributions: ResolvedContribution[];
  value: unknown;
  shadowed: ResolvedContribution[];
}

export interface CapabilityDescriptor {
  kind: "tool" | "resource" | "event" | "extension-point" | "permission";
  id: string;
  packageId: string;
  packageVersion: string;
  capabilityApi: string;
}

interface StoredExtensionPoint {
  manifest: Manifest;
  definition: ExtensionPointDefinition;
  key: string;
}

function extensionKey(id: string, capabilityApi: string): string {
  const api = parseApiVersion(capabilityApi);
  return `${id}@${api.major}`;
}

export class CapabilityRegistry {
  private readonly packages = new Map<string, Manifest>();
  private readonly tools = new Map<string, ToolBinding>();
  private readonly resources = new Map<string, ResourceBinding>();
  private readonly events = new Map<string, EventBinding>();
  private readonly permissions = new Map<string, PermissionDefinition>();
  private readonly extensionPoints = new Map<string, StoredExtensionPoint>();

  register(manifest: Manifest): void {
    if (this.packages.has(manifest.id)) {
      throw new CoreError("PACKAGE_ALREADY_REGISTERED", `Package already registered: ${manifest.id}`, {
        packageId: manifest.id
      });
    }

    this.packages.set(manifest.id, manifest);
    try {
      if (manifest.kind === "spec") {
        this.registerSpecDefinitions(manifest);
      }
      this.registerProvidedCapabilities(manifest);
    } catch (error) {
      this.unregister(manifest.id);
      throw error;
    }
  }

  private registerSpecDefinitions(manifest: Manifest): void {
    for (const permission of manifest.defines?.permissions ?? []) {
      if (this.permissions.has(permission.action)) {
        throw new CoreError(
          "DUPLICATE_PERMISSION_DEFINITION",
          `Permission already defined: ${permission.action}`,
          { action: permission.action, packageId: manifest.id }
        );
      }
      this.permissions.set(permission.action, { ...permission });
    }

    for (const event of manifest.defines?.events ?? []) {
      this.registerEvent(manifest, event);
    }

    for (const extensionPoint of manifest.defines?.extensionPoints ?? []) {
      const key = extensionKey(extensionPoint.id, extensionPoint.capabilityApi);
      if (this.extensionPoints.has(key)) {
        throw new CoreError(
          "DUPLICATE_EXTENSION_POINT",
          `Extension point already defined: ${key}`,
          { extensionPoint: key, packageId: manifest.id }
        );
      }
      this.extensionPoints.set(key, {
        manifest,
        definition: { ...extensionPoint },
        key
      });
    }
  }

  private registerProvidedCapabilities(manifest: Manifest): void {
    for (const tool of manifest.provides?.tools ?? []) {
      if (this.tools.has(tool.id)) {
        throw new CoreError("DUPLICATE_CAPABILITY", `Tool already provided: ${tool.id}`, {
          capabilityId: tool.id,
          packageId: manifest.id
        });
      }
      this.tools.set(tool.id, { manifest, definition: { ...tool } });
    }

    for (const resource of manifest.provides?.resources ?? []) {
      if (this.resources.has(resource.id)) {
        throw new CoreError("DUPLICATE_CAPABILITY", `Resource already provided: ${resource.id}`, {
          capabilityId: resource.id,
          packageId: manifest.id
        });
      }
      this.resources.set(resource.id, { manifest, definition: { ...resource } });
    }

    for (const event of manifest.provides?.events ?? []) {
      this.registerEvent(manifest, event);
    }
  }

  private registerEvent(manifest: Manifest, event: EventDefinition): void {
    if (this.events.has(event.id)) {
      throw new CoreError("DUPLICATE_CAPABILITY", `Event already provided: ${event.id}`, {
        capabilityId: event.id,
        packageId: manifest.id
      });
    }
    this.events.set(event.id, { manifest, definition: { ...event } });
  }

  unregister(packageId: string): void {
    const existing = this.packages.get(packageId);
    const definedPermissions = new Set(
      (existing?.defines?.permissions ?? []).map((item) => item.action)
    );
    this.packages.delete(packageId);

    for (const [id, binding] of this.tools) {
      if (binding.manifest.id === packageId) this.tools.delete(id);
    }
    for (const [id, binding] of this.resources) {
      if (binding.manifest.id === packageId) this.resources.delete(id);
    }
    for (const [id, binding] of this.events) {
      if (binding.manifest.id === packageId) this.events.delete(id);
    }
    for (const [key, stored] of this.extensionPoints) {
      if (stored.manifest.id === packageId) this.extensionPoints.delete(key);
    }

    for (const action of definedPermissions) {
      this.permissions.delete(action);
    }
  }

  hasPackage(packageId: string): boolean {
    return this.packages.has(packageId);
  }

  getPackage(packageId: string): Manifest | undefined {
    return this.packages.get(packageId);
  }

  listPackages(): Manifest[] {
    return [...this.packages.values()].sort((left, right) => left.id.localeCompare(right.id));
  }

  getTool(toolId: string): ToolBinding | undefined {
    return this.tools.get(toolId);
  }

  getResource(resourceId: string): ResourceBinding | undefined {
    return this.resources.get(resourceId);
  }

  getEvent(eventId: string): EventBinding | undefined {
    return this.events.get(eventId);
  }

  getPermission(action: string): PermissionDefinition | undefined {
    return this.permissions.get(action);
  }

  listPermissions(): PermissionDefinition[] {
    return [...this.permissions.values()].sort((left, right) =>
      left.action.localeCompare(right.action)
    );
  }

  listTools(): ToolBinding[] {
    return [...this.tools.values()].sort((left, right) =>
      left.definition.id.localeCompare(right.definition.id)
    );
  }

  listResources(): ResourceBinding[] {
    return [...this.resources.values()].sort((left, right) =>
      left.definition.id.localeCompare(right.definition.id)
    );
  }

  listEvents(): EventBinding[] {
    return [...this.events.values()].sort((left, right) =>
      left.definition.id.localeCompare(right.definition.id)
    );
  }

  listExtensionPoints(): StoredExtensionPoint[] {
    return [...this.extensionPoints.values()].sort((left, right) =>
      left.key.localeCompare(right.key)
    );
  }

  resolveExtensionPoint(
    extensionPointId: string,
    major: number,
    options: { selection?: string } = {}
  ): ExtensionResolution {
    const key = `${extensionPointId}@${major}`;
    const stored = this.extensionPoints.get(key);
    if (!stored) {
      throw new CoreError("UNKNOWN_EXTENSION_POINT", `Unknown extension point: ${key}`, {
        extensionPoint: key
      });
    }

    const contributions: ResolvedContribution[] = [];
    for (const manifest of this.packages.values()) {
      for (const [contributionKey, items] of Object.entries(manifest.contributes ?? {})) {
        const [id, contributionMajor] = contributionKey.split("@");
        if (id !== extensionPointId || Number(contributionMajor) !== major) continue;
        for (const item of items) {
          contributions.push({
            packageId: manifest.id,
            packageVersion: manifest.version,
            definition: item,
            stableId: `${manifest.id}/${item.id}`
          });
        }
      }
    }

    const sorted = this.sortContributions(contributions);
    const selected = options.selection
      ? sorted.filter(
          (item) =>
            item.stableId === options.selection || item.packageId === options.selection
        )
      : sorted;

    let resolved: ResolvedContribution[];
    let shadowed: ResolvedContribution[] = [];
    switch (stored.definition.conflictPolicy) {
      case "single":
        if (selected.length === 0) {
          resolved = [];
        } else if (selected.length === 1) {
          resolved = selected;
        } else {
          throw new CoreError(
            "EXTENSION_CONFLICT",
            `Extension point ${key} accepts one contribution but found ${selected.length}`,
            {
              extensionPoint: key,
              candidates: selected.map((item) => item.stableId)
            },
            [{ action: "select_contribution", extensionPoint: key, candidates: selected.map((item) => item.stableId) }]
          );
        }
        break;
      case "first":
        resolved = selected.slice(0, 1);
        shadowed = sorted.filter((item) => !resolved.includes(item));
        break;
      case "merge":
        resolved = sorted;
        break;
      case "all":
        resolved = sorted;
        break;
    }

    if (stored.definition.cardinality === "single" && resolved.length > 1) {
      throw new CoreError("EXTENSION_CONFLICT", `Single extension point ${key} resolved multiple`, {
        extensionPoint: key,
        count: resolved.length
      });
    }

    let value: unknown;
    if (stored.definition.conflictPolicy === "merge") {
      const values = resolved.map((item) => item.definition.value);
      if (!values.every((item) => item && typeof item === "object" && !Array.isArray(item))) {
        throw new CoreError(
          "EXTENSION_MERGE_INVALID",
          `Extension point ${key} requires object contributions for merge`,
          { extensionPoint: key }
        );
      }
      value = Object.assign({}, ...values);
    } else if (stored.definition.cardinality === "single") {
      value = resolved[0]?.definition.value;
    } else {
      value = resolved.map((item) => item.definition.value);
    }

    return {
      extensionPoint: stored.definition,
      contributions: resolved,
      value,
      shadowed
    };
  }

  private sortContributions(items: ResolvedContribution[]): ResolvedContribution[] {
    const byId = new Map(items.map((item) => [item.stableId, item]));
    const indegree = new Map<string, number>();
    const edges = new Map<string, Set<string>>();

    for (const item of items) {
      indegree.set(item.stableId, 0);
      edges.set(item.stableId, new Set());
    }

    for (const item of items) {
      for (const before of item.definition.before ?? []) {
        if (!byId.has(before)) {
          throw new CoreError("UNKNOWN_CONTRIBUTION_REFERENCE", `Unknown contribution: ${before}`, {
            contribution: item.stableId,
            reference: before
          });
        }
        if (!edges.get(item.stableId)?.has(before)) {
          edges.get(item.stableId)?.add(before);
          indegree.set(before, (indegree.get(before) ?? 0) + 1);
        }
      }
      for (const after of item.definition.after ?? []) {
        if (!byId.has(after)) {
          throw new CoreError("UNKNOWN_CONTRIBUTION_REFERENCE", `Unknown contribution: ${after}`, {
            contribution: item.stableId,
            reference: after
          });
        }
        if (!edges.get(after)?.has(item.stableId)) {
          edges.get(after)?.add(item.stableId);
          indegree.set(item.stableId, (indegree.get(item.stableId) ?? 0) + 1);
        }
      }
    }

    const ready = items
      .filter((item) => (indegree.get(item.stableId) ?? 0) === 0)
      .sort((left, right) => {
        const priority = (right.definition.priority ?? 0) - (left.definition.priority ?? 0);
        return priority !== 0 ? priority : left.stableId.localeCompare(right.stableId);
      });

    const sorted: ResolvedContribution[] = [];
    while (ready.length > 0) {
      const next = ready.shift();
      if (!next) break;
      sorted.push(next);
      const dependents = [...(edges.get(next.stableId) ?? [])];
      dependents.sort();
      for (const dependent of dependents) {
        const remaining = (indegree.get(dependent) ?? 1) - 1;
        indegree.set(dependent, remaining);
        if (remaining === 0) {
          const item = byId.get(dependent);
          if (item) {
            ready.push(item);
            ready.sort((left, right) => {
              const priority = (right.definition.priority ?? 0) - (left.definition.priority ?? 0);
              return priority !== 0 ? priority : left.stableId.localeCompare(right.stableId);
            });
          }
        }
      }
    }

    if (sorted.length !== items.length) {
      throw new CoreError("CONTRIBUTION_CYCLE", "Contribution ordering contains a cycle", {
        contributions: items.map((item) => item.stableId)
      });
    }
    return sorted;
  }

  verifyDependency(dependency: { id: string; version: string }): boolean {
    const manifest = this.packages.get(dependency.id);
    return manifest ? satisfies(manifest.version, dependency.version) : false;
  }

  verifyRuntime(runtimeId: string, runtimeVersion: string): boolean {
    const manifest = this.packages.get(runtimeId);
    return manifest
      ? capabilityApiCompatible(manifest.coreApi, runtimeVersion) && satisfies(manifest.version, runtimeVersion)
      : false;
  }

  describe(): CapabilityDescriptor[] {
    const result: CapabilityDescriptor[] = [];
    for (const binding of this.listTools()) {
      result.push({
        kind: "tool",
        id: binding.definition.id,
        packageId: binding.manifest.id,
        packageVersion: binding.manifest.version,
        capabilityApi: binding.definition.capabilityApi
      });
    }
    for (const binding of this.listResources()) {
      result.push({
        kind: "resource",
        id: binding.definition.id,
        packageId: binding.manifest.id,
        packageVersion: binding.manifest.version,
        capabilityApi: binding.definition.capabilityApi
      });
    }
    for (const binding of this.listEvents()) {
      result.push({
        kind: "event",
        id: binding.definition.id,
        packageId: binding.manifest.id,
        packageVersion: binding.manifest.version,
        capabilityApi: binding.definition.capabilityApi
      });
    }
    for (const stored of this.listExtensionPoints()) {
      result.push({
        kind: "extension-point",
        id: stored.definition.id,
        packageId: stored.manifest.id,
        packageVersion: stored.manifest.version,
        capabilityApi: stored.definition.capabilityApi
      });
    }
    for (const permission of this.listPermissions()) {
      result.push({
        kind: "permission",
        id: permission.action,
        packageId: "",
        packageVersion: "",
        capabilityApi: "1.0"
      });
    }
    return result.sort((left, right) => left.id.localeCompare(right.id));
  }
}
