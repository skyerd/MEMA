/**
 * 文件名: declarative-runtime-lifecycle.test.ts
 * 描述: 声明式 Runtime 激活去重、取消信号传播、失败清理与有界停用验收。
 */

import assert from "node:assert/strict";
import test from "node:test";
import { CoreError } from "../packages/common/src/errors.js";
import type { EventHandler } from "../packages/core/src/events.js";
import type {
  Logger,
  PluginContext,
  PluginImplementation,
  ToolExecutionContext
} from "../packages/core/src/kernel.js";
import { MemoryPluginStorage } from "../packages/core/src/plugin-storage.js";
import {
  createDeclarativeRuntimeAdapter,
  type DeclarativeCapabilitySource,
  type DeclarativePermissionPort
} from "../packages/declarative/src/runtime.js";
import type {
  DeclarativePlugin,
  DeclarativeStep,
  Manifest
} from "../packages/spec/src/types.js";
import { DECLARATIVE_ENTRY_FORMAT, DECLARATIVE_RUNTIME_ID } from "../packages/spec/src/validate.js";
import { expectCode } from "./helpers.js";

const PACKAGE_ID = "org.test.plugins.lifecycle";
const RUN_TOOL = `${PACKAGE_ID}.run`;
const DYNAMIC_RESOURCE = `${PACKAGE_ID}.dynamic`;
const PROVIDER_ID = "org.test.provider";
const PROVIDER_RESOURCE = `${PROVIDER_ID}.value`;
const DEACTIVATION_TIMEOUT_MS = 20;
const TEST_WATCHDOG_MS = 250;

interface Deferred {
  readonly promise: Promise<void>;
  resolve(): void;
}

function deferred(): Deferred {
  const holder: { resolve?: () => void } = {};
  const promise = new Promise<void>((resolve) => {
    holder.resolve = resolve;
  });
  return {
    promise,
    resolve: () => {
      const resolve = holder.resolve;
      if (!resolve) throw new Error("Deferred resolver is unavailable");
      resolve();
    }
  };
}

interface ControlledRead {
  readonly started: Deferred;
  readonly release: Deferred;
}

class FakeSubscriptions {
  subscribeCalls = 0;
  active = 0;
  disposed = 0;
  failOnCall?: number;
  private readonly handlers = new Map<string, Set<EventHandler>>();

  subscribe(topics: string[], handler: EventHandler): {
    id: string;
    topics: string[];
    dispose(): void;
  } {
    this.subscribeCalls += 1;
    const id = `subscription-${this.subscribeCalls}`;
    if (this.failOnCall === this.subscribeCalls) {
      throw new CoreError("TEST_SUBSCRIBE_FAILED", "Controlled subscription failure", { id });
    }
    for (const topic of topics) {
      const handlers = this.handlers.get(topic) ?? new Set<EventHandler>();
      handlers.add(handler);
      this.handlers.set(topic, handlers);
    }
    this.active += 1;
    let disposed = false;
    return {
      id,
      topics: [...topics],
      dispose: () => {
        if (disposed) return;
        disposed = true;
        this.disposed += 1;
        this.active -= 1;
        for (const topic of topics) this.handlers.get(topic)?.delete(handler);
      }
    };
  }

  async emit(topic: string, id = "event-1"): Promise<void> {
    const envelope = {
      id,
      publisherId: PACKAGE_ID,
      topic,
      sequence: 1,
      timestamp: 0,
      delivery: "volatile" as const,
      payload: {}
    };
    for (const handler of [...(this.handlers.get(topic) ?? [])]) {
      await handler(envelope);
    }
  }
}

class FakePluginEnvironment {
  readonly subscriptions = new FakeSubscriptions();
  readonly resourceReads: string[] = [];
  readonly context: PluginContext;
  private readonly controlledReads: ControlledRead[] = [];

  constructor(manifest: Manifest) {
    this.context = {
      packageId: manifest.id,
      version: manifest.version,
      logger: silentLogger,
      capabilities: {
        invoke: async () => null
      },
      resources: {
        read: async (resourceId) => this.readResource(resourceId)
      },
      events: {
        subscribe: (topics, handler) => this.subscriptions.subscribe(topics, handler),
        publish: async () => undefined
      },
      tasks: {
        submit: () => {
          throw new Error("Tasks are not used by this lifecycle fixture");
        }
      },
      storage: new MemoryPluginStorage()
    };
  }

  blockNextRead(): ControlledRead {
    const control = { started: deferred(), release: deferred() };
    this.controlledReads.push(control);
    return control;
  }

  private async readResource(resourceId: string): Promise<unknown> {
    this.resourceReads.push(resourceId);
    const control = this.controlledReads.shift();
    if (control) {
      control.started.resolve();
      await control.release.promise;
    }
    return { resourceId, read: this.resourceReads.length };
  }
}

class FakePermissions implements DeclarativePermissionPort {
  constructor(private readonly manifest: Manifest) {}

  getRevocationEpoch(): number {
    return 0;
  }

  listGrants(): Array<{
    action: string;
    resource: string;
    revoked: boolean;
    expiresAt: number;
  }> {
    return (this.manifest.permissions ?? []).map((permission) => ({
      action: permission.action,
      resource: permission.resource,
      revoked: false,
      expiresAt: Number.MAX_SAFE_INTEGER
    }));
  }
}

const silentLogger: Logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined
};

function readSteps(): DeclarativeStep[] {
  return [
    {
      id: "first",
      kind: "resource.read",
      resourceId: PROVIDER_RESOURCE,
      resource: ""
    },
    {
      id: "second",
      kind: "resource.read",
      resourceId: PROVIDER_RESOURCE,
      resource: ""
    }
  ];
}

interface FixtureOptions {
  readonly toolSteps?: DeclarativeStep[];
  readonly dynamicResourceSteps?: DeclarativeStep[];
  readonly triggerCount?: number;
}

function createDeclarations(options: FixtureOptions): {
  manifest: Manifest;
  plugin: DeclarativePlugin;
} {
  const toolSteps = options.toolSteps ?? [
    { id: "value", kind: "const", value: "ok" } as DeclarativeStep
  ];
  const triggerCount = options.triggerCount ?? 0;
  const usesProvider = toolSteps.some((step) => step.kind === "resource.read") ||
    (options.dynamicResourceSteps?.some((step) => step.kind === "resource.read") ?? false);
  const events = Array.from({ length: triggerCount }, (_value, index) => ({
    id: `${PACKAGE_ID}.event-${index}`,
    capabilityApi: "1.0"
  }));
  const manifest: Manifest = {
    schemaVersion: 1,
    id: PACKAGE_ID,
    version: "1.0.0",
    kind: "plugin",
    publisher: "org.test",
    coreApi: "1.0",
    runtime: { id: DECLARATIVE_RUNTIME_ID, version: "^1.0.0" },
    entry: { module: "plugin.json", format: DECLARATIVE_ENTRY_FORMAT },
    permissions: [
      ...(usesProvider
        ? [{ action: "provider.read", resource: "capability/**", reason: "controlled read" }]
        : []),
      ...(triggerCount > 0
        ? [{ action: "event.subscribe", resource: "event/**", reason: "controlled trigger" }]
        : [])
    ],
    provides: {
      tools: [{
        id: RUN_TOOL,
        capabilityApi: "1.0",
        permission: usesProvider ? "provider.read" : "lifecycle.run",
        interaction: "interactive",
        sideEffect: usesProvider ? "read" : "none",
        idempotent: true
      }],
      resources: options.dynamicResourceSteps
        ? [{
            id: DYNAMIC_RESOURCE,
            capabilityApi: "1.0",
            permission: "provider.read"
          }]
        : [],
      events
    }
  };
  const toolOutputId = toolSteps.at(-1)?.id ?? "value";
  const dynamicSteps = options.dynamicResourceSteps;
  const plugin: DeclarativePlugin = {
    schemaVersion: 1,
    tools: {
      [RUN_TOOL]: {
        inputSchema: true,
        outputSchema: true,
        steps: toolSteps,
        output: { var: `$steps.${toolOutputId}` },
        timeoutMs: 1_000
      }
    },
    resources: dynamicSteps
      ? {
          [DYNAMIC_RESOURCE]: {
            schema: true,
            read: {
              steps: dynamicSteps,
              output: { var: `$steps.${dynamicSteps.at(-1)?.id ?? "value"}` },
              timeoutMs: 1_000
            }
          }
        }
      : {},
    triggers: events.map((event, index) => ({
      id: `on_event_${index}`,
      kind: "event",
      event: event.id,
      tool: RUN_TOOL,
      input: { var: "$event" },
      idempotencyKey: { var: "$event.id" },
      concurrency: "parallel",
      queueLimit: 4
    }))
  };
  return { manifest, plugin };
}

function capabilitySource(manifest: Manifest): DeclarativeCapabilitySource {
  const providerManifest: Manifest = {
    schemaVersion: 1,
    id: PROVIDER_ID,
    version: "1.0.0",
    kind: "plugin",
    publisher: "org.test",
    coreApi: "1.0",
    runtime: { id: "org.insertall.runtime.local", version: "^1.0.0" },
    entry: { module: "index.js" },
    permissions: [],
    provides: { tools: [], resources: [], events: [] }
  };
  return {
    getTool: () => undefined,
    getResource: (id) => id === PROVIDER_RESOURCE
      ? {
          manifest: providerManifest,
          definition: {
            id: PROVIDER_RESOURCE,
            capabilityApi: "1.0",
            permission: "provider.read"
          }
        }
      : undefined,
    getEvent: (id) => {
      const definition = manifest.provides?.events?.find((event) => event.id === id);
      return definition ? { manifest, definition } : undefined;
    }
  };
}

function fixture(options: FixtureOptions = {}): {
  implementation: PluginImplementation;
  environment: FakePluginEnvironment;
} {
  const { manifest, plugin } = createDeclarations(options);
  const adapter = createDeclarativeRuntimeAdapter({
    deactivationTimeoutMs: DEACTIVATION_TIMEOUT_MS
  });
  const implementation = adapter.createImplementation({
    manifest,
    entry: { plugin },
    capabilities: capabilitySource(manifest),
    permissions: new FakePermissions(manifest)
  });
  return { implementation, environment: new FakePluginEnvironment(manifest) };
}

function toolContext(signal?: AbortSignal): ToolExecutionContext {
  return {
    caller: { kind: "host", id: "host:lifecycle-test" },
    signal,
    logger: silentLogger,
    invoke: async () => {
      throw new Error("Nested host invocation is not used by this lifecycle fixture");
    }
  };
}

async function settleWithin<T>(promise: Promise<T>, timeoutMs = TEST_WATCHDOG_MS): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const watchdog = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error("Operation exceeded test watchdog")), timeoutMs);
  });
  try {
    return await Promise.race([promise, watchdog]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function activate(
  implementation: PluginImplementation,
  environment: FakePluginEnvironment
): Promise<Awaited<ReturnType<NonNullable<PluginImplementation["activate"]>>>> {
  const activateImplementation = implementation.activate;
  assert.ok(activateImplementation);
  return activateImplementation(environment.context);
}

test("并发/重复 activate 共用操作且只有一个 Trigger；重复 deactivate 幂等", async () => {
  const { implementation, environment } = fixture({ triggerCount: 1 });
  const activateImplementation = implementation.activate;
  const deactivateImplementation = implementation.deactivate;
  assert.ok(activateImplementation);
  assert.ok(deactivateImplementation);

  const firstPending = activateImplementation(environment.context);
  const concurrent = activateImplementation(environment.context);
  assert.strictEqual(firstPending, concurrent);
  const first = await firstPending;
  assert.strictEqual(await concurrent, first);
  assert.strictEqual(await activateImplementation(environment.context), first);
  assert.equal(environment.subscriptions.subscribeCalls, 1);
  assert.equal(environment.subscriptions.active, 1);

  const deactivateActivation = first.deactivate;
  assert.ok(deactivateActivation);
  const firstStop = deactivateActivation();
  assert.strictEqual(deactivateActivation(), firstStop);
  assert.strictEqual(deactivateImplementation(), firstStop);
  await settleWithin(Promise.all([firstStop, deactivateActivation(), deactivateImplementation()]));
  assert.equal(environment.subscriptions.active, 0);
  assert.equal(environment.subscriptions.disposed, 1);

  const second = await activateImplementation(environment.context);
  assert.notStrictEqual(second, first);
  assert.equal(environment.subscriptions.subscribeCalls, 2);
  assert.equal(environment.subscriptions.active, 1);
  await second.deactivate?.();
  assert.equal(environment.subscriptions.active, 0);
});

test("激活中途失败会清理已建立订阅，重试不遗留旧 Trigger", async () => {
  const { implementation, environment } = fixture({ triggerCount: 2 });
  environment.subscriptions.failOnCall = 2;
  await assert.rejects(
    activate(implementation, environment),
    (error) => expectCode(error, "TEST_SUBSCRIBE_FAILED")
  );
  assert.equal(environment.subscriptions.subscribeCalls, 2);
  assert.equal(environment.subscriptions.active, 0);
  assert.equal(environment.subscriptions.disposed, 1);

  environment.subscriptions.failOnCall = undefined;
  const activation = await activate(implementation, environment);
  assert.equal(environment.subscriptions.subscribeCalls, 4);
  assert.equal(environment.subscriptions.active, 2);
  await activation.deactivate?.();
  assert.equal(environment.subscriptions.active, 0);
});

test("Tool 合并调用方 signal，取消后不会开始下一读取步骤", async () => {
  const { implementation, environment } = fixture({ toolSteps: readSteps() });
  const activation = await activate(implementation, environment);
  const tool = activation.tools?.[RUN_TOOL];
  assert.ok(tool);
  const control = environment.blockNextRead();
  const caller = new AbortController();
  const pending = Promise.resolve(tool({}, toolContext(caller.signal)));
  await settleWithin(control.started.promise);

  caller.abort();
  const rejected = assert.rejects(
    pending,
    (error) => expectCode(error, "DECLARATIVE_CANCELLED")
  );
  control.release.resolve();
  await rejected;
  assert.equal(environment.resourceReads.length, 1);
  await activation.deactivate?.();
});

test("在途读取不协作时 deactivate 仍有界完成，停新且 activation signal 阻止后续步骤", async () => {
  const { implementation, environment } = fixture({ toolSteps: readSteps() });
  const activation = await activate(implementation, environment);
  const tool = activation.tools?.[RUN_TOOL];
  const deactivate = activation.deactivate;
  assert.ok(tool);
  assert.ok(deactivate);
  const control = environment.blockNextRead();
  const pending = Promise.resolve(tool({}, toolContext()));
  await settleWithin(control.started.promise);

  await settleWithin(Promise.resolve(deactivate()));
  await assert.rejects(
    Promise.resolve(tool({}, toolContext())),
    (error) => expectCode(error, "DECLARATIVE_CANCELLED")
  );
  assert.equal(environment.resourceReads.length, 1, "停用后不得分派新读取");
  await Promise.all([deactivate(), implementation.deactivate?.()]);

  const rejected = assert.rejects(
    pending,
    (error) => expectCode(error, "DECLARATIVE_CANCELLED")
  );
  control.release.resolve();
  await rejected;
  assert.equal(environment.resourceReads.length, 1, "取消后不得进入第二读取步骤");
});

test("动态 Resource 的计划调用使用 activation signal", async () => {
  const { implementation, environment } = fixture({ dynamicResourceSteps: readSteps() });
  const activation = await activate(implementation, environment);
  const resource = activation.resources?.[DYNAMIC_RESOURCE];
  const deactivate = activation.deactivate;
  assert.ok(resource);
  assert.ok(deactivate);
  const control = environment.blockNextRead();
  const pending = Promise.resolve(resource("", toolContext()));
  await settleWithin(control.started.promise);

  await settleWithin(Promise.resolve(deactivate()));
  const rejected = assert.rejects(
    pending,
    (error) => expectCode(error, "DECLARATIVE_CANCELLED")
  );
  control.release.resolve();
  await rejected;
  assert.equal(environment.resourceReads.length, 1);
});

test("Trigger 的在途计划使用 activation signal，停用后不进入后续步骤", async () => {
  const { implementation, environment } = fixture({
    toolSteps: readSteps(),
    triggerCount: 1
  });
  const activation = await activate(implementation, environment);
  const deactivate = activation.deactivate;
  assert.ok(deactivate);
  const control = environment.blockNextRead();
  await environment.subscriptions.emit(`${PACKAGE_ID}.event-0`);
  await settleWithin(control.started.promise);

  await settleWithin(Promise.resolve(deactivate()));
  control.release.resolve();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(environment.resourceReads.length, 1);
  assert.equal(environment.subscriptions.active, 0);
});
