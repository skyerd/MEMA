/**
 * 任务领域插件（宿主自带，runtime.local）。
 *
 * 数据通过 context.storage 持久化到宿主数据目录，重启不丢。
 * 它只暴露"任务"这一层语义，第三方声明式插件通过 tool.invoke / resource.read 组合，
 * 不需要也不允许改动这里的实现。
 *
 * 存储带版本号，且**没有迁移器**：字段结构一旦变化就升 `STORE_REVISION`，
 * 由新的领域插件版本自己认领旧数据；旧版本读到不认识的 revision 会失败关闭，
 * 绝不猜测字段含义、更不会把用户数据按新结构写回去。
 */

const STORAGE_KEY = "tasks";

/** 当前存储布局版本。改字段结构时 +1，并同时提供读旧版的分支。 */
const STORE_REVISION = 1;

const STATUS_OPEN = "open";
const STATUS_DONE = "done";

function storageRevisionError(message, details) {
  // 前缀带上稳定码：内核会把普通 Error 包成 PLUGIN_ACTIVATION_FAILED，
  // 只有把码写进 message，日志里才能一眼认出是"数据版本不认识"而不是别的激活失败。
  const error = new Error(`DOMAIN_STORE_REVISION_UNSUPPORTED: ${message}`);
  error.code = "DOMAIN_STORE_REVISION_UNSUPPORTED";
  error.details = details;
  return error;
}

/**
 * 把落盘内容解析成任务数组。
 *
 * - `{ revision: 1, tasks: [...] }`：当前布局；
 * - `[...]`：v0.1 的裸数组，视为 revision 1 读取（下次写入时自动升级，不丢数据）；
 * - 其它任何形状：失败关闭，不写盘。
 */
function readTasks(stored) {
  if (stored === undefined || stored === null) return [];
  let current = Array.isArray(stored) ? { revision: 0, tasks: stored } : stored;
  if (typeof current !== "object" || current === null || Array.isArray(current)) {
    throw storageRevisionError("Task store is not a recognized shape", {
      found: typeof stored,
      expected: STORE_REVISION
    });
  }
  while (current.revision < STORE_REVISION) {
    if (current.revision === 0 && Array.isArray(current.tasks)) {
      current = { revision: 1, tasks: structuredClone(current.tasks) };
      continue;
    }
    throw storageRevisionError(
      `No task store migration from revision: ${String(current.revision)}`,
      { found: current.revision ?? null, expected: STORE_REVISION }
    );
  }
  if (current.revision !== STORE_REVISION || !Array.isArray(current.tasks)) {
    throw storageRevisionError(
      `Unsupported task store revision: ${String(current.revision)}; expected ${STORE_REVISION}`,
      { found: current.revision ?? null, expected: STORE_REVISION }
    );
  }
  return structuredClone(current.tasks);
}

function today() {
  const now = new Date();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${now.getFullYear()}-${month}-${day}`;
}

function normalizeDate(value) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new Error("dueDate must be YYYY-MM-DD");
  }
  const parsed = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime())) throw new Error("dueDate is not a valid date");
  return value;
}

function nextSequence(tasks) {
  let max = 0;
  for (const task of tasks) {
    const matched = /^task-(\d+)$/.exec(task.id ?? "");
    if (matched) max = Math.max(max, Number.parseInt(matched[1], 10));
  }
  return max + 1;
}

function sortTasks(tasks) {
  // 未完成在前；有截止日的按日期升序，没有的按创建时间倒序。
  return [...tasks].sort((left, right) => {
    if (left.status !== right.status) return left.status === STATUS_OPEN ? -1 : 1;
    if (left.dueDate && right.dueDate && left.dueDate !== right.dueDate) {
      return left.dueDate < right.dueDate ? -1 : 1;
    }
    if (left.dueDate && !right.dueDate) return -1;
    if (!left.dueDate && right.dueDate) return 1;
    return left.createdAt < right.createdAt ? 1 : -1;
  });
}

export async function activate(context) {
  const stored = await context.storage.get(STORAGE_KEY);
  let tasks = readTasks(stored);
  let accepting = true;
  let mutationQueue = Promise.resolve();
  let notificationQueue = Promise.resolve();

  const notify = (topic, payload) => {
    const delivery = notificationQueue.then(() => context.events.publish(topic, payload));
    notificationQueue = delivery.then(
      () => undefined,
      () => undefined
    );
    void delivery.catch((error) => {
      context.logger.error("Task event notification failed", {
        topic,
        message: error instanceof Error ? error.message : String(error)
      });
    });
  };

  const persist = (candidate) =>
    context.storage.set(STORAGE_KEY, { revision: STORE_REVISION, tasks: candidate });

  const enqueue = (operation) => {
    const result = mutationQueue.then(async () => {
      if (!accepting) throw new Error("Task domain is deactivating");
      return operation();
    });
    mutationQueue = result.then(
      () => undefined,
      () => undefined
    );
    return result;
  };

  const findIndex = (source, id) => {
    const index = source.findIndex((task) => task.id === id);
    if (index < 0) throw new Error(`task not found: ${id}`);
    return index;
  };

  const create = async (input) => {
    const task = await enqueue(async () => {
      const title = typeof input?.title === "string" ? input.title.trim() : "";
      if (!title) throw new Error("title is required");
      if (title.length > 200) throw new Error("title is too long");

      const created = {
        id: `task-${nextSequence(tasks)}`,
        title,
        status: STATUS_OPEN,
        dueDate: normalizeDate(input?.dueDate),
        createdAt: new Date().toISOString(),
        completedAt: null
      };
      const candidate = [...structuredClone(tasks), created];
      await persist(candidate);
      tasks = candidate;
      return { ...created };
    });
    notify("org.insertall.plugins.tasks.task-created", { task: { ...task } });
    return task;
  };

  const complete = async (input) => {
    let changed = false;
    const task = await enqueue(async () => {
      const candidate = structuredClone(tasks);
      const index = findIndex(candidate, input?.id);
      const current = candidate[index];
      if (current.status === STATUS_DONE) return { ...current };
      current.status = STATUS_DONE;
      current.completedAt = new Date().toISOString();
      await persist(candidate);
      tasks = candidate;
      changed = true;
      return { ...current };
    });
    if (changed) {
      notify("org.insertall.plugins.tasks.task-completed", { task: { ...task } });
    }
    return task;
  };

  const reopen = (input) =>
    enqueue(async () => {
      const candidate = structuredClone(tasks);
      const index = findIndex(candidate, input?.id);
      const task = candidate[index];
      if (task.status === STATUS_OPEN) return { ...task };
      task.status = STATUS_OPEN;
      task.completedAt = null;
      await persist(candidate);
      tasks = candidate;
      return { ...task };
    });

  const remove = (input) =>
    enqueue(async () => {
      const candidate = structuredClone(tasks);
      const index = findIndex(candidate, input?.id);
      candidate.splice(index, 1);
      await persist(candidate);
      tasks = candidate;
      return { removed: true };
    });

  const list = async () => sortTasks(tasks).map((task) => ({ ...task }));

  const summary = async () => {
    const date = today();
    let open = 0;
    let done = 0;
    let overdue = 0;
    let dueToday = 0;
    for (const task of tasks) {
      if (task.status === STATUS_DONE) {
        done += 1;
        continue;
      }
      open += 1;
      if (task.dueDate) {
        if (task.dueDate < date) overdue += 1;
        else if (task.dueDate === date) dueToday += 1;
      }
    }
    return { date, total: tasks.length, open, done, overdue, dueToday };
  };

  return {
    tools: {
      "org.insertall.plugins.tasks.create": create,
      "org.insertall.plugins.tasks.complete": complete,
      "org.insertall.plugins.tasks.reopen": reopen,
      "org.insertall.plugins.tasks.remove": remove
    },
    resources: {
      "org.insertall.plugins.tasks.list": list,
      "org.insertall.plugins.tasks.summary": summary
    },
    deactivate: async () => {
      accepting = false;
      await mutationQueue;
      await notificationQueue;
      tasks = [];
    }
  };
}
