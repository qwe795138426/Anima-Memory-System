// Trusted same-page extension. Owner names group lifecycle, not credentials.
const service = 'anima.status';
const owner = 'third-party/Anima-Memory-System';

// Independent read-only decision. Never give the shadow path a model or a writer.
export function planStatus({ last, index, current, version }, message, complete) {
  if (!version || !current() || !last || last.is_user || last.is_system || last.extra?.background_draft ||
      Number(message?.message_id) !== index || message.is_user || (last.mes !== undefined && message.message !== last.mes) ||
      (message.swipe_id ?? 0) !== (last.swipe_id ?? 0) ||
      !(message.role === 'assistant' || message.is_user === false) || !complete(message.message)) return null;
  return { op: service, index, version };
}

export function createStatusPilot({ context, message, complete, eligible, execute, configured, recover }) {
  let mode = 'disabled';
  let registry, revoke, unregister, comparison, session, registration;
  let pending = 0;
  let generation = 0;

  function resetSession() {
    generation++;
    comparison = undefined;
    session?.abort();
    session = new AbortController();
  }

  function disconnect() {
    generation++;
    comparison = undefined;
    registration = undefined;
    session?.abort();
    session = undefined;
    unregister?.();
    unregister = undefined;
  }

  function connect() {
    resetSession();
    // An old callback must never borrow a replacement registration's grant.
    // Chat changes renew the session within the same registration.
    const key = registration = Symbol();
    const live = () => registration === key && !!session;
    unregister = context().registerBackgroundEffect?.(service, () => live() && configured(),
      effect => live() ? dispatch(effect) : Promise.resolve(false),
      recover && ((effect, data) => live() && configured() && recover({ ...effect, signal: session.signal }, data)));
  }

  function activate({ dispose, listen, signal }) {
    if (pending) throw Error('Waiting for status settlement');
    dispose(disconnect);
    listen(context().eventSource, 'chat_id_changed', resetSession);
    connect();
    if (typeof unregister !== 'function') throw Error('Status cleanup unavailable');
    return async (effect, run, legacyTarget) => {
      if (!run) return planStatus(effect, message(), complete);
      // Shadow keeps the legacy eligibility decision. Both modes use the
      // same cancellable queue and one-shot dispatch ticket for execution.
      const target = mode === 'shadow' ? legacyTarget : planStatus(effect, message(), complete);
      if (!target) {
        await effect.progress('rejected');
        return false;
      }
      const current = () => !signal.aborted && effect.current();
      const guarded = fn => async (...args) => {
        if (!current()) throw Error('Status service disabled');
        await fn(...args);
        if (!current()) throw Error('Status service disabled');
      };
      return effect.schedule(effect.signal, () => current() && execute({ ...effect, current, pilot: true,
        begin: guarded(effect.begin), progress: guarded(effect.progress), check: guarded(effect.check),
        dispatchTicket: () => {
          if (!current()) throw Error('Status service disabled');
          return effect.dispatchTicket();
        } }));
    };
  }

  function setMode(next) {
    if (!['legacy', 'shadow', 'active', 'disabled'].includes(next)) throw Error('Invalid status mode');
    const host = context();
    if (mode === next && (!registry || registry === host.services)) return true;
    if (pending && next !== 'disabled') return false;
    disconnect();
    revoke?.();
    registry = revoke = undefined;
    mode = 'disabled';
    try {
      if (next === 'active' || next === 'shadow') {
        if (host.services?.version !== 1 || !host.registerBackgroundEffect || !host.schedulePluginEffects) return false;
        registry = host.services;
        // No listener, effect or model call until the host grants this registration.
        revoke = registry.register(owner, { id: service, version: 1, approval: 'status' }, activate);
      } else if (next === 'legacy') {
        connect();
      }
      mode = next;
      return true;
    } catch {
      disconnect();
      registry = undefined;
      return false;
    }
  }

  async function dispatch(effect) {
    if (!session || !effect.current()) return false;
    const epoch = generation;
    let closed = false;
    const current = () => !closed && generation === epoch && !session?.signal.aborted && effect.current();
    const task = { ...effect, current, signal: session.signal };
    pending++;
    let settled = false;
    const end = () => {
      if (settled) return;
      closed = settled = true;
      pending--;
    };
    effect.onSettled?.(end);
    try {
      if (mode === 'legacy') return eligible(task) ? await execute(task) : undefined;
      const handle = await registry.resolve(service, 1);
      if (!current()) return false;
      if (mode === 'active') return await handle.call(task, true);
      const legacy = eligible(task) ? { op: service, index: task.index, version: task.version } : null;
      const shadow = await handle.call(task, false);
      if (!current()) return false;
      comparison = { legacy, shadow };
      if (legacy) return await handle.call(task, true, legacy);
    } finally {
      closed = true;
      if (!effect.onSettled) end();
    }
  }
  setMode('legacy');
  return { setMode, enabled: () => !!session && mode === 'legacy',
    // Capture before generation_ended awaits. A new grant cannot adopt an old event.
    captureSession: () => session?.signal,
    inspect: () => ({ mode, pending, connected: !!session, comparison: structuredClone(comparison) }) };
}
