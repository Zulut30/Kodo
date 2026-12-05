const invalidPlan = message => Object.assign(new Error(message), { code: 'invalid_plan' });

function validateReadyQueue(tasks, limit) {
  if (!Array.isArray(tasks) || !Number.isSafeInteger(limit) || limit < 1)
    throw invalidPlan('Invalid ready queue tasks or concurrency');
  const byId = new Map();
  for (const task of tasks) {
    if (!task || typeof task.id !== 'string' || !task.id || byId.has(task.id) || !Array.isArray(task.dependsOn))
      throw invalidPlan('Ready queue requires unique task IDs and dependencies');
    byId.set(task.id, task);
  }
  const visited = new Set(),
    visiting = new Set();
  function visit(task) {
    if (visiting.has(task.id)) throw invalidPlan('Cyclic ready queue dependencies');
    if (visited.has(task.id)) return;
    visiting.add(task.id);
    for (const id of task.dependsOn) {
      if (!byId.has(id)) throw invalidPlan(`Unknown ready queue dependency: ${id}`);
      visit(byId.get(id));
    }
    visiting.delete(task.id);
    visited.add(task.id);
  }
  for (const task of tasks) visit(task);
  return byId;
}

function applyQueueEvents(state) {
  for (const { kind, task, ok } of state.events.splice(0)) {
    if (kind === 'prepare') {
      state.preparing.delete(task);
      if (ok) state.prepared.add(task);
    } else if (kind === 'execute') {
      if (ok) state.completed.push(task);
      else state.busy.delete(task);
    } else {
      state.integrating = undefined;
      state.busy.delete(task);
      state.prepared.delete(task);
    }
  }
}

function scheduleReadyTasks(state, { tasks, byId, limit, isIntegrated, prepare, compatible, execute, start, fail }) {
  const ready = tasks.filter(
    task =>
      !state.busy.has(task) &&
      !state.preparing.has(task) &&
      !isIntegrated(task) &&
      task.dependsOn.every(id => isIntegrated(byId.get(id))),
  );
  for (const task of ready) {
    if (state.busy.size + state.preparing.size >= limit) break;
    if (!state.prepared.has(task) || !compatible(task, [...state.busy])) continue;
    state.busy.add(task);
    start('execute', task, () => execute(task));
  }
  // Routing is cached while a prepared task waits for a compatible
  // slot. Preparation itself is tracked and drained like execution,
  // allowing completions to integrate while routing awaits I/O.
  for (const task of ready) {
    if (state.busy.size + state.preparing.size >= limit) break;
    if (state.busy.has(task) || state.prepared.has(task)) continue;
    state.preparing.add(task);
    start('prepare', task, () => prepare(task));
  }
  if (!state.pending && tasks.every(isIntegrated)) return true;
  if (!state.pending)
    fail(Object.assign(new Error('Не осталось исполняемых узлов плана'), { code: 'scheduler_deadlock' }));
  return false;
}

// Dispatch only. Persisted state, routing, worktrees and bounded retries belong
// to the caller; a fulfilled attempt need not have integrated its task yet.
export async function runReadyQueue({ tasks, limit, isIntegrated, prepare, compatible, execute, integrate, signal }) {
  const byId = validateReadyQueue(tasks, limit);
  const state = {
    preparing: new Set(),
    prepared: new Set(),
    busy: new Set(),
    completed: [],
    events: [],
    integrating: undefined,
    pending: 0,
    failed: false,
    failure: undefined,
    integrationFailed: false,
    wake: undefined,
  };
  const notify = () => {
    const resolve = state.wake;
    state.wake = undefined;
    resolve?.();
  };
  const fail = error => {
    if (!state.failed) {
      state.failed = true;
      state.failure = error;
    }
    notify();
  };
  const abort = () => fail(Object.assign(new Error('Запуск отменён'), { code: 'cancelled' }));
  // Every rejection is observed immediately, including synchronous callback
  // throws. Completion notifications wake one dispatcher; no polling/race loop
  // accumulates handlers on an unrelated slow execution.
  function start(kind, task, action) {
    state.pending++;
    Promise.resolve()
      .then(action)
      .then(
        () => {
          state.events.push({ kind, task, ok: true });
          state.pending--;
          notify();
        },
        error => {
          if (kind === 'integrate') state.integrationFailed = true;
          state.events.push({ kind, task, ok: false });
          state.pending--;
          fail(error);
        },
      );
  }
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  try {
    for (;;) {
      applyQueueEvents(state);
      try {
        // An execution/preparation failure still drains successful results.
        // A failed merge owns integration until the caller recovers it. Abort
        // leaves completed work persisted without starting a repair/session.
        if (!state.integrating && state.completed.length && !state.integrationFailed && !signal?.aborted) {
          state.integrating = state.completed.shift();
          const task = state.integrating;
          start('integrate', task, () => integrate(task));
        }
        if (
          !state.failed &&
          scheduleReadyTasks(state, { tasks, byId, limit, isIntegrated, prepare, compatible, execute, start, fail })
        )
          return;
      } catch (error) {
        fail(error);
      }
      if (state.failed && !state.pending) throw state.failure;
      if (!state.events.length)
        await new Promise(resolve => {
          state.wake = resolve;
        });
    }
  } finally {
    signal?.removeEventListener('abort', abort);
  }
}
