/**
 * 文件名: worker-bootstrap.mjs
 * 描述: Worker 子进程入口，负责严格 JSON 边界、响应 session 校验和命令去重。
 */
import { pathToFileURL } from "node:url";

const PROTOCOL = "insertall-ipc";
const VERSION = 1;
const SESSION_ID = process.env.INSERTALL_WORKER_SESSION ?? "worker-session";
const REVOCATION_EPOCH = Number(process.env.INSERTALL_REVOCATION_EPOCH ?? "0");

const REQUEST_ID_MIN_LENGTH = 8;
const REQUEST_ID_MAX_LENGTH = 128;
const REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]+$/;
const MAX_DEPTH = 32;
const MAX_OBJECT_KEYS = 256;
const MAX_ARRAY_ITEMS = 4096;
const MAX_COMPLETED_COMMANDS = 256;
const MAX_IN_FLIGHT_COMMANDS = 64;
const MAX_COMPLETED_DELIVERIES = 256;
const MAX_TASK_DEFINITIONS = 1024;
const MAX_TASK_EXECUTIONS = 256;
const PROGRESS_MIN_INTERVAL_MS = 100;

let sequence = 0;
let eventSubscriptionSequence = 0;
let taskRunSequence = 0;
let pluginModule;
let activation;
const pending = new Map();
const eventSubscriptions = new Map();
const completedDeliveries = new Map();
const completedDeliveryOrder = [];
const commandLedger = new Map();
const completedCommandOrder = [];
let inFlightCommands = 0;
const taskDefinitions = new Map();
const taskRunKeys = new Map();
const taskExecutions = new Map();

function send(message) {
  if (process.send) process.send(message);
}

function isValidRequestId(value) {
  return (
    typeof value === "string" &&
    value.length >= REQUEST_ID_MIN_LENGTH &&
    value.length <= REQUEST_ID_MAX_LENGTH &&
    REQUEST_ID_PATTERN.test(value)
  );
}

function payloadError(reason) {
  return Object.assign(new Error("IPC payload must be strict plain JSON"), {
    code: "IPC_PAYLOAD_NOT_SERIALIZABLE",
    details: { reason }
  });
}

function protocolError(message) {
  return Object.assign(new Error(message), {
    code: "WORKER_PROTOCOL_VIOLATION",
    details: {}
  });
}

function identityError(message) {
  return Object.assign(new Error(message), {
    code: "CALLER_IDENTITY_UNTRUSTED",
    details: {}
  });
}

function reusedError() {
  return Object.assign(new Error("IPC request id was reused with a different request body"), {
    code: "REQUEST_ID_REUSED",
    details: {}
  });
}

function eventBridgeError(code, message, details = {}) {
  return Object.assign(new Error(message), { code, details });
}

function closedSubscriptionError() {
  return eventBridgeError("EVENT_SUBSCRIPTION_CLOSED", "Event subscription is closed");
}

function handlerFailedError(error) {
  return eventBridgeError(
    "EVENT_HANDLER_FAILED",
    error instanceof Error ? error.message : String(error),
    {}
  );
}

function taskError(code, message, details = {}) {
  return Object.assign(new Error(message), { code, details });
}

function assertJsonSafe(value, depth, seen) {
  const currentDepth = depth ?? 0;
  const visited = seen ?? new Set();
  if (currentDepth > MAX_DEPTH) throw payloadError("depth-exceeded");
  if (value === null || typeof value === "string" || typeof value === "boolean") return;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw payloadError("non-finite-number");
    return;
  }
  if (typeof value !== "object") {
    throw payloadError(`unsupported-type:${typeof value}`);
  }
  if (visited.has(value)) throw payloadError("cycle");
  visited.add(value);
  try {
    if (Array.isArray(value)) {
      if (value.length > MAX_ARRAY_ITEMS) throw payloadError("array-too-large");
      for (const item of value) assertJsonSafe(item, currentDepth + 1, visited);
      return;
    }
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw payloadError("non-plain-object");
    }
    const keys = Reflect.ownKeys(value);
    if (keys.length > MAX_OBJECT_KEYS) throw payloadError("object-too-many-keys");
    for (const key of keys) {
      if (typeof key !== "string") throw payloadError("symbol-key");
      assertJsonSafe(value[key], currentDepth + 1, visited);
    }
  } finally {
    visited.delete(value);
  }
}

function sanitizeJson(value, fallback = null) {
  try {
    assertJsonSafe(value, 0, new Set());
    return value;
  } catch {
    return fallback;
  }
}

function stableStringify(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  return `{${Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`)
    .join(",")}}`;
}

function commandDigest(message) {
  return stableStringify({
    sessionId: message.sessionId,
    method: message.method,
    params: message.params ?? null
  });
}

function errorPayload(error) {
  return {
    code: typeof error?.code === "string" ? error.code : "PLUGIN_ERROR",
    message: error instanceof Error ? error.message : String(error),
    details: sanitizeJson(error?.details, {})
  };
}

function successResponse(id, result) {
  return {
    protocol: PROTOCOL,
    version: VERSION,
    type: "response",
    id,
    sessionId: SESSION_ID,
    ok: true,
    result: result ?? null
  };
}

function errorResponse(id, error) {
  return {
    protocol: PROTOCOL,
    version: VERSION,
    type: "response",
    id,
    sessionId: SESSION_ID,
    ok: false,
    error: errorPayload(error)
  };
}

function sendResponse(response) {
  try {
    assertJsonSafe(response, 0, new Set());
    send(response);
  } catch {
    try {
      send(errorResponse(response.id, payloadError("response-not-serializable")));
    } catch {
      // 通道已关闭，没有可安全发送的响应。
    }
  }
}

function request(method, params, timeoutMs = 30_000) {
  return new Promise((resolve, reject) => {
    const safeParams = params === undefined ? null : params;
    try {
      assertJsonSafe(safeParams, 0, new Set());
    } catch (error) {
      reject(error);
      return;
    }

    const id = `worker-${String(++sequence).padStart(8, "0")}`;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(Object.assign(new Error("Worker request timed out"), { code: "WORKER_TIMEOUT" }));
    }, timeoutMs);
    pending.set(id, { resolve, reject, timer });
    send({
      protocol: PROTOCOL,
      version: VERSION,
      type: "request",
      id,
      method,
      params: safeParams,
      sessionId: SESSION_ID,
      deadlineAt: Date.now() + timeoutMs,
      revocationEpoch: REVOCATION_EPOCH
    });
  });
}

function createLogger(level) {
  return (message, details) =>
    send({
      protocol: PROTOCOL,
      version: VERSION,
      type: "event",
      event: "event.emit",
      sessionId: SESSION_ID,
      payload: {
        level,
        message: typeof message === "string" ? message : String(message),
        details: sanitizeJson(details, null)
      }
    });
}

function deliveryKey(state, deliveryId) {
  return `${state.id}\u0000${deliveryId}`;
}

function rememberDelivery(key, record) {
  completedDeliveries.set(key, record);
  completedDeliveryOrder.push(key);
  while (completedDeliveryOrder.length > MAX_COMPLETED_DELIVERIES) {
    const evicted = completedDeliveryOrder.shift();
    if (evicted !== undefined) completedDeliveries.delete(evicted);
  }
}

/**
 * 同一订阅的所有 delivery 通过本地 Promise 链严格串行；
 * deliveryId 的终态结果缓存最近 256 条，重复投递不再执行 handler。
 */
function scheduleDelivery(state, item) {
  const task = state.chain.then(async () => {
    if (state.phase !== "ready") throw closedSubscriptionError();
    const key = deliveryKey(state, item.deliveryId);
    const completed = completedDeliveries.get(key);
    if (completed) {
      if (completed.ok) return { ...completed.ack, duplicate: true };
      throw completed.error;
    }

    try {
      await state.handler(item.event);
    } catch (error) {
      const failure = handlerFailedError(error);
      rememberDelivery(key, { ok: false, error: failure });
      throw failure;
    }

    const ack = {
      deliveryId: item.deliveryId,
      status: "handled",
      duplicate: false
    };
    rememberDelivery(key, { ok: true, ack });
    return ack;
  });

  state.chain = task.then(
    () => undefined,
    () => undefined
  );
  task.then(item.resolve, item.reject);
}

function rejectCachedDeliveries(state, error) {
  const cached = state.queue.splice(0);
  for (const item of cached) item.reject(error);
}

function disposeEventSubscription(subscriptionId) {
  const state = eventSubscriptions.get(subscriptionId);
  if (!state || state.phase === "closed") return;
  state.phase = "closed";
  eventSubscriptions.delete(subscriptionId);
  rejectCachedDeliveries(state, closedSubscriptionError());
  state.rejectReady?.(closedSubscriptionError());
  if (!state.unsubscribeRequested) {
    state.unsubscribeRequested = true;
    void request("event.unsubscribe", { subscriptionId }).catch(() => undefined);
  }
}

function createEventSubscription(topics, handler) {
  if (typeof handler !== "function") {
    throw eventBridgeError("EVENT_HANDLER_FAILED", "Event handler must be a function");
  }
  if (!Array.isArray(topics) || topics.length === 0) {
    throw eventBridgeError("EVENT_TOPIC_NOT_FOUND", "At least one event topic is required");
  }

  const id = `subscription-${++eventSubscriptionSequence}`;
  let resolveReady;
  let rejectReady;
  const ready = new Promise((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  // 调用方可能只关心 dispose 而不 await ready，避免未处理 rejection。
  ready.catch(() => undefined);

  const state = {
    id,
    topics: [...topics],
    handler,
    phase: "handshaking",
    queue: [],
    chain: Promise.resolve(),
    resolveReady,
    rejectReady,
    unsubscribeRequested: false
  };
  eventSubscriptions.set(id, state);

  void request("event.subscribe", {
    subscriptionId: id,
    topics: [...topics],
    delivery: "volatile"
  })
    .then((result) => {
      if (state.phase !== "handshaking") throw closedSubscriptionError();
      state.phase = "ready";
      state.resolveReady?.(result);
      const cached = state.queue.splice(0);
      for (const item of cached) scheduleDelivery(state, item);
    })
    .catch((error) => {
      if (state.phase === "closed") {
        state.rejectReady?.(closedSubscriptionError());
        return;
      }
      state.phase = "failed";
      eventSubscriptions.delete(id);
      rejectCachedDeliveries(state, error);
      state.rejectReady?.(error);
    });

  return {
    id,
    topics: [...topics],
    ready,
    get state() {
      return state.phase;
    },
    dispose: () => disposeEventSubscription(id)
  };
}

function handleEventDelivery(params) {
  const subscriptionId = params?.subscriptionId;
  const state =
    typeof subscriptionId === "string" ? eventSubscriptions.get(subscriptionId) : undefined;
  if (!state || state.phase === "failed") {
    throw eventBridgeError(
      "EVENT_SUBSCRIPTION_NOT_FOUND",
      "Event subscription is not known to this worker",
      { subscriptionId: typeof subscriptionId === "string" ? subscriptionId : null }
    );
  }
  if (state.phase === "closed") throw closedSubscriptionError();

  const deliveryId = params?.deliveryId;
  if (typeof deliveryId !== "string" || deliveryId.length === 0) {
    throw protocolError("event.deliveryId is required");
  }

  return new Promise((resolve, reject) => {
    const item = { deliveryId, event: params?.event, resolve, reject };
    if (state.phase === "handshaking") {
      // 握手期只缓存，按 Host 投递顺序等待 ready 后释放。
      state.queue.push(item);
      return;
    }
    if (state.phase === "ready") {
      scheduleDelivery(state, item);
      return;
    }
    reject(closedSubscriptionError());
  });
}

function taskHandle(record, runKey) {
  const taskId = typeof record?.taskId === "string" ? record.taskId : "";
  if (!taskId) throw taskError("TASK_SUBMISSION_INVALID", "Host returned an invalid task record");
  return {
    taskId,
    runKey,
    get state() {
      const execution = taskExecutions.get(taskId);
      return execution?.state ?? record.state ?? "queued";
    },
    get: () => request("task.get", { taskId }),
    cancel: (reason) => request("task.cancel", { taskId, reason })
  };
}

async function submitTask(submission) {
  if (!submission || typeof submission !== "object" || Array.isArray(submission)) {
    throw taskError("TASK_SUBMISSION_INVALID", "Task submission must be an object");
  }
  if (typeof submission.run !== "function") {
    throw taskError("TASK_SUBMISSION_INVALID", "Task submission requires a run callback");
  }
  if (typeof submission.idempotencyKey !== "string" || submission.idempotencyKey.length === 0) {
    throw taskError("TASK_IDEMPOTENCY_KEY_REQUIRED", "Task idempotencyKey is required");
  }
  if (taskDefinitions.size >= MAX_TASK_DEFINITIONS) {
    throw taskError("QUEUE_FULL", "Worker task definition limit reached", {
      maxDefinitions: MAX_TASK_DEFINITIONS
    });
  }

  const runKey = `run-${++taskRunSequence}`;
  const params = {
    runKey,
    idempotencyKey: submission.idempotencyKey,
    lane: typeof submission.lane === "string" ? submission.lane : "normal",
    priority: Number.isInteger(submission.priority) ? submission.priority : 0,
    timeoutMs: Number.isInteger(submission.timeoutMs) ? submission.timeoutMs : 30_000
  };
  if (Number.isFinite(submission.deadlineAt)) params.deadlineAt = submission.deadlineAt;
  if (Number.isFinite(submission.validUntil)) params.validUntil = submission.validUntil;
  if (submission.metadata !== undefined) params.metadata = submission.metadata;

  // callback 只保留在 Worker 本地；IPC 参数中只出现 runKey。
  const definition = {
    runKey,
    callback: submission.run,
    idempotencyKey: submission.idempotencyKey
  };
  taskDefinitions.set(runKey, definition);
  try {
    const record = await request("task.submit", params);
    if (typeof record?.taskId !== "string") {
      throw taskError("TASK_SUBMISSION_INVALID", "Host returned an invalid task record");
    }
    taskRunKeys.set(record.taskId, runKey);
    return taskHandle(record, runKey);
  } catch (error) {
    taskDefinitions.delete(runKey);
    throw error;
  }
}

function sendTaskProgress(execution, payload) {
  if (execution.state !== "accepted" && execution.state !== "running") return;
  execution.lastProgressSentAt = Date.now();
  send({
    protocol: PROTOCOL,
    version: VERSION,
    type: "event",
    event: "task.progress",
    sessionId: SESSION_ID,
    payload
  });
}

function flushTaskProgress(execution) {
  execution.progressTimer = undefined;
  const payload = execution.pendingProgress;
  execution.pendingProgress = undefined;
  if (!payload) return;
  sendTaskProgress(execution, payload);
}

/**
 * 进度单调递增；默认 10 次/秒，窗口内只保留最新一条。
 */
function emitTaskProgress(execution, update) {
  if (execution.state !== "accepted" && execution.state !== "running") return;
  if (!update || typeof update !== "object" || Array.isArray(update)) {
    throw taskError("TASK_PROGRESS_INVALID", "Task progress update must be an object");
  }
  const safe = sanitizeJson(update, undefined);
  if (safe === undefined) {
    throw taskError("TASK_PROGRESS_INVALID", "Task progress update is not plain JSON");
  }
  if (update.percent !== undefined) {
    if (
      typeof update.percent !== "number" ||
      !Number.isFinite(update.percent) ||
      update.percent < 0 ||
      update.percent > 100
    ) {
      throw taskError("TASK_PROGRESS_INVALID", "Task progress percent is out of range");
    }
    if (execution.lastPercent !== undefined && update.percent < execution.lastPercent) {
      throw taskError("TASK_PROGRESS_INVALID", "Task progress percent must not decrease");
    }
    execution.lastPercent = update.percent;
  }

  execution.progressSequence += 1;
  const payload = {
    taskId: execution.taskId,
    executionId: execution.executionId,
    progressSequence: execution.progressSequence,
    update: safe
  };
  const now = Date.now();
  if (
    execution.lastProgressSentAt !== undefined &&
    now - execution.lastProgressSentAt < PROGRESS_MIN_INTERVAL_MS
  ) {
    execution.pendingProgress = payload;
    if (!execution.progressTimer) {
      execution.progressTimer = setTimeout(
        () => flushTaskProgress(execution),
        PROGRESS_MIN_INTERVAL_MS - (now - execution.lastProgressSentAt)
      );
    }
    return;
  }
  sendTaskProgress(execution, payload);
}

async function settleTask(execution, outcome, result, error) {
  if (execution.state === "settled" || execution.state === "settling") return;
  execution.state = "settling";
  if (execution.progressTimer) clearTimeout(execution.progressTimer);
  execution.progressTimer = undefined;
  execution.pendingProgress = undefined;

  const terminalDigest = stableStringify({
    taskId: execution.taskId,
    executionId: execution.executionId,
    outcome,
    result: result ?? null,
    error: error ?? null
  });
  const params = {
    taskId: execution.taskId,
    executionId: execution.executionId,
    outcome,
    terminalDigest,
    lastProgressSequence: execution.progressSequence
  };
  if (result !== undefined) params.result = sanitizeJson(result, null);
  if (error !== undefined) params.error = error;

  try {
    await request("task.settled", params);
  } catch {
    // 终态冲突或 Host 已超时：Host 记录 lateOutcome；Worker 不重跑 callback。
  }
  execution.state = "settled";
  taskExecutions.delete(execution.taskId);
  taskDefinitions.delete(execution.runKey);
  const mappedRunKey = taskRunKeys.get(execution.taskId);
  if (mappedRunKey === execution.runKey) taskRunKeys.delete(execution.taskId);
}

function executeTask(execution) {
  execution.state = "running";
  const definition = taskDefinitions.get(execution.runKey);
  if (!definition) {
    void settleTask(
      execution,
      "failed",
      undefined,
      taskError("TASK_RUN_REJECTED", "Task callback is no longer available")
    );
    return;
  }
  const context = {
    taskId: execution.taskId,
    executionId: execution.executionId,
    signal: execution.controller.signal,
    progress: (update) => emitTaskProgress(execution, update)
  };
  Promise.resolve()
    .then(() => definition.callback(context))
    .then(
      (result) => settleTask(execution, "succeeded", result, undefined),
      (error) => {
        const payload = errorPayload(error);
        if (execution.cancelRequested) {
          void settleTask(execution, "cancelled", undefined, payload);
        } else {
          void settleTask(execution, "failed", undefined, payload);
        }
      }
    )
    .catch(() => undefined);
}

function handleTaskRun(params) {
  const taskId = params?.taskId;
  const executionId = params?.executionId;
  const runKey = params?.runKey;
  if (
    typeof taskId !== "string" ||
    taskId.length === 0 ||
    typeof executionId !== "string" ||
    executionId.length === 0 ||
    typeof runKey !== "string" ||
    runKey.length === 0
  ) {
    throw protocolError("task.run params are invalid");
  }
  const definition = taskDefinitions.get(runKey);
  if (!definition) {
    throw taskError("TASK_RUN_REJECTED", "Unknown task runKey", { runKey });
  }
  const existing = taskExecutions.get(taskId);
  if (existing) {
    if (existing.executionId !== executionId) {
      throw taskError("TASK_EXECUTION_MISMATCH", "Task executionId does not match the current attempt", {
        taskId
      });
    }
    return { taskId, executionId, accepted: true, duplicate: true };
  }
  if (taskExecutions.size >= MAX_TASK_EXECUTIONS) {
    throw taskError("TASK_RUN_REJECTED", "Worker task execution limit reached", {
      maxExecutions: MAX_TASK_EXECUTIONS
    });
  }

  const execution = {
    taskId,
    executionId,
    runKey,
    controller: new AbortController(),
    state: "accepted",
    progressSequence: 0,
    lastPercent: undefined,
    lastProgressSentAt: undefined,
    pendingProgress: undefined,
    progressTimer: undefined,
    cancelRequested: false
  };
  taskExecutions.set(taskId, execution);
  void executeTask(execution);
  return { taskId, executionId, accepted: true, duplicate: false };
}

function handleTaskCancel(params) {
  const taskId = params?.taskId;
  if (typeof taskId !== "string" || taskId.length === 0) {
    throw protocolError("task.cancel taskId is required");
  }
  const execution = taskExecutions.get(taskId);
  if (!execution) {
    const runKey = taskRunKeys.get(taskId);
    if (runKey !== undefined) {
      taskRunKeys.delete(taskId);
      taskDefinitions.delete(runKey);
    }
    return { taskId, accepted: true };
  }
  if (
    typeof params?.executionId === "string" &&
    params.executionId.length > 0 &&
    params.executionId !== execution.executionId
  ) {
    throw taskError("TASK_EXECUTION_MISMATCH", "Task cancel executionId does not match", {
      taskId
    });
  }
  execution.cancelRequested = true;
  execution.controller.abort(
    typeof params?.reason === "string" && params.reason.length > 0
      ? params.reason
      : "Task cancelled"
  );
  return { taskId, executionId: execution.executionId, accepted: true };
}

function createContext() {
  return {
    logger: {
      debug: createLogger("debug"),
      info: createLogger("info"),
      warn: createLogger("warn"),
      error: createLogger("error")
    },
    capabilities: {
      invoke: (toolId, input, options) =>
        request("capability.invoke", {
          toolId,
          input: input ?? null,
          resource: options?.resource ?? null
        })
    },
    resources: {
      read: (resourceId, resource) =>
        request("resource.read", { resourceId, resource })
    },
    events: {
      subscribe: (topics, handler) => createEventSubscription(topics, handler),
      publish: (topic, payload) => request("event.publish", { topic, payload })
    },
    tasks: {
      submit: (submission) => submitTask(submission),
      get: (taskId) => request("task.get", { taskId }),
      cancel: (taskId, reason) => request("task.cancel", { taskId, reason })
    }
  };
}

function handleHostResponse(message) {
  if (message.sessionId !== SESSION_ID) return;
  const pendingRequest = pending.get(message.id);
  if (!pendingRequest) return;
  pending.delete(message.id);
  clearTimeout(pendingRequest.timer);
  if (message.ok) {
    pendingRequest.resolve(message.result);
  } else {
    pendingRequest.reject(
      Object.assign(new Error(message.error?.message ?? "Worker request failed"), {
        code: message.error?.code ?? "WORKER_REQUEST_FAILED",
        details: message.error?.details
      })
    );
  }
}

async function executeCommand(message) {
  switch (message.method) {
    case "runtime.init": {
      const entryModule = message.params?.entryModule;
      if (typeof entryModule !== "string") throw new Error("entryModule is required");
      pluginModule = await import(pathToFileURL(entryModule).href);
      return { initialized: true };
    }
    case "plugin.activate": {
      const context = createContext();
      activation = pluginModule?.activate ? await pluginModule.activate(context) : {};
      return {
        tools: Object.keys(activation?.tools ?? {}),
        resources: Object.keys(activation?.resources ?? {})
      };
    }
    case "tool.invoke": {
      const toolId = message.params?.toolId;
      const handler = activation?.tools?.[toolId];
      if (typeof handler !== "function") throw new Error(`Unknown tool: ${toolId}`);
      return await handler(message.params?.input, createContext());
    }
    case "resource.read": {
      const resourceId = message.params?.resourceId;
      const handler = activation?.resources?.[resourceId];
      if (typeof handler !== "function") throw new Error(`Unknown resource: ${resourceId}`);
      return await handler(message.params?.resource, createContext());
    }
    case "event.deliver": {
      return await handleEventDelivery(message.params ?? {});
    }
    case "task.run": {
      return handleTaskRun(message.params ?? {});
    }
    case "task.cancel": {
      return handleTaskCancel(message.params ?? {});
    }
    case "plugin.deactivate": {
      await activation?.deactivate?.();
      return { deactivated: true };
    }
    case "runtime.shutdown": {
      setTimeout(() => process.exit(0), 10);
      return { shuttingDown: true };
    }
    default:
      throw protocolError(`Unknown host method: ${message.method}`);
  }
}

function rememberCommand(id, record) {
  record.done = true;
  inFlightCommands = Math.max(0, inFlightCommands - 1);
  completedCommandOrder.push(id);
  while (completedCommandOrder.length > MAX_COMPLETED_COMMANDS) {
    const evicted = completedCommandOrder.shift();
    const entry = evicted === undefined ? undefined : commandLedger.get(evicted);
    if (entry?.done) commandLedger.delete(evicted);
  }
}

function dispatchCommand(message) {
  if (!isValidRequestId(message.id)) {
    sendResponse(errorResponse(message.id, protocolError("IPC request id is invalid")));
    return;
  }
  if (message.sessionId !== SESSION_ID) {
    sendResponse(
      errorResponse(message.id, identityError("IPC request session does not match channel"))
    );
    return;
  }

  let digest;
  try {
    digest = commandDigest(message);
  } catch (error) {
    sendResponse(errorResponse(message.id, error));
    return;
  }

  const existing = commandLedger.get(message.id);
  if (existing) {
    if (existing.digest !== digest) {
      sendResponse(errorResponse(message.id, reusedError()));
      return;
    }
    if (existing.done) {
      sendResponse(existing.response);
      return;
    }
    existing.promise.then((response) => sendResponse(response));
    return;
  }

  const record = { digest, done: false, response: null, promise: null };
  if (inFlightCommands >= MAX_IN_FLIGHT_COMMANDS) {
    sendResponse(
      errorResponse(
        message.id,
        Object.assign(new Error("Too many in-flight Worker commands"), {
          code: "WORKER_PENDING_LIMIT",
          details: { maxInFlight: MAX_IN_FLIGHT_COMMANDS }
        })
      )
    );
    return;
  }
  inFlightCommands += 1;
  record.promise = executeCommand(message)
    .then((result) => {
      const response = successResponse(message.id, result);
      record.response = response;
      rememberCommand(message.id, record);
      return response;
    })
    .catch((error) => {
      const response = errorResponse(message.id, error);
      record.response = response;
      rememberCommand(message.id, record);
      return response;
    });
  commandLedger.set(message.id, record);
  record.promise.then((response) => sendResponse(response));
}

process.on("message", (message) => {
  if (!message || message.protocol !== PROTOCOL || message.version !== VERSION) {
    process.exit(70);
    return;
  }
  if (message.type === "response") {
    handleHostResponse(message);
    return;
  }
  if (message.type === "request") {
    dispatchCommand(message);
  }
});

send({
  protocol: PROTOCOL,
  version: VERSION,
  type: "event",
  event: "runtime.ready",
  sessionId: SESSION_ID,
  payload: { pid: process.pid }
});