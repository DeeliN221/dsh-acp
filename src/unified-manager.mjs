import { CopilotManager } from './manager.mjs';
import { engineDefinition, cliEnvironment, modelState, filterConfig, modelOption, selectOptions, authenticationError, effortOption, normalizeEffort } from './engines.mjs';
import { mkdir, readFile, appendFile, realpath } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

const digest = value => createHash('sha256').update(value).digest('hex');
const identityKey = ({ userId, device }) => JSON.stringify([userId, device]);
function identity(input) {
  if (!input || typeof input.userId !== 'string' || !input.userId.trim() || typeof input.device !== 'string' || !input.device.trim()) throw new Error('Explicit userId and device required');
  return { userId: input.userId, device: input.device };
}
function exposedEvent(e, engine, loginRequired) {
  if (e.type === 'session_ready') return { ...e, data: { ...e.data, models: loginRequired ? { currentModelId: null, availableModels: [] } : modelState(engine, e.data.models, e.data.configOptions), configOptions: loginRequired ? [] : filterConfig(engine, e.data.configOptions) } };
  if (e.type === 'session_update' && e.data.sessionUpdate === 'config_option_update') return { ...e, data: { ...e.data, configOptions: loginRequired ? [] : filterConfig(engine, e.data.configOptions) } };
  return e;
}

class EngineManager extends CopilotManager {
  constructor(options, engine, changed) { super(options); this.engine = engine; this.changed = changed; }
  async restore() {
    await super.restore();
    for (const s of this.sessions.values()) {
      for (const e of s.events) {
        if (e.type === 'model_confirmed') s.models = { ...s.models, currentModelId: e.data.modelId };
        if ((e.type === 'turn_error' || e.type === 'disconnected') && authenticationError(e.data.message)) s.loginRequired = true;
      }
    }
  }
  emit(s, type, data) {
    if ((type === 'turn_error' || type === 'disconnected') && authenticationError(data.message)) {
      s.loginRequired = true;
      this.clearPermissions(s, 'authentication_required');
    }
    if (s.switching && !s.switchConfirmed && type === 'session_update' && data.sessionUpdate === 'config_option_update') return;
    const e = super.emit(s, type, data);
    this.changed?.(s, type);
    return e;
  }
  snapshot(id) {
    const value = super.snapshot(id);
    if (!id) return value;
    const s = this.get(id);
    if (s.switching && s.previousModelState) Object.assign(value, s.previousModelState);
    return { ...value, state: value.state === 'archived' ? 'archived' : s.loginRequired ? 'login_required' : value.state,
      readonly: value.state === 'archived', recovery: 'readonly_archive',
      models: s.loginRequired ? { currentModelId: null, availableModels: [] } : modelState(this.engine, value.models, value.configOptions),
      configOptions: s.loginRequired ? [] : filterConfig(this.engine, value.configOptions),
      events: value.events.map(e => exposedEvent(e, this.engine, s.loginRequired)) };
  }
  /**
   * Change the engine's reasoning effort on a live idle session.
   * @param id - session id
   * @param effort - DSH reasoning-effort id (max degrades to xhigh when absent)
   * @returns a snapshot carrying the confirmed config options
   */
  async setEffort(id, effort) {
    const s = this.get(id);
    if (s.state !== 'idle' || s.dead || s.loginRequired || s.switching) throw new Error('Reasoning effort switching requires a live idle authenticated session');
    const option = effortOption(s.configOptions);
    if (!option) throw new Error('This engine exposes no reasoning effort option');
    const value = normalizeEffort(s.configOptions, effort);
    if (value === undefined) throw new Error('Requested reasoning effort is not offered by this engine');
    const result = await s.connection.agent.request('session/set_config_option', { sessionId: s.acpSessionId, configId: option.id, value }, { signal: AbortSignal.timeout(this.rpcTimeoutMs) });
    s.configOptions = result.configOptions ?? s.configOptions;
    this.emit(s, 'session_update', { sessionUpdate: 'config_option_update', configOptions: s.configOptions });
    return this.snapshot(id);
  }
  async setModel(id, modelId) {
    const s = this.get(id);
    if (s.state !== 'idle' || s.dead || s.loginRequired || s.switching) throw new Error('Model switching requires a live idle authenticated session');
    const visible = modelState(this.engine, s.models, s.configOptions);
    if (!visible.availableModels.some(m => m.modelId === modelId)) throw new Error('Model was not advertised by this engine');
    const previous = { models: s.models, configOptions: s.configOptions };
    const option = modelOption(s.configOptions);
    s.switching = true; s.previousModelState = previous;
    try {
      if (option) {
        const result = await s.connection.agent.request('session/set_config_option', { sessionId: s.acpSessionId, configId: option.id, value: modelId }, { signal: AbortSignal.timeout(this.rpcTimeoutMs) });
        const confirmed = modelOption(result.configOptions ?? s.configOptions);
        if (confirmed?.currentValue !== modelId || !selectOptions(confirmed.options ?? []).some(o => o.value === modelId)) throw new Error('Agent did not confirm requested model');
        s.configOptions = result.configOptions ?? s.configOptions;
        s.models = { ...s.models, currentModelId: modelId };
        s.switchConfirmed = true;
        this.emit(s, 'session_update', { sessionUpdate: 'config_option_update', configOptions: s.configOptions });
      } else {
        // A successful set_model response is ACP's acknowledgement; no state changes precede it.
        await s.connection.agent.request('session/set_model', { sessionId: s.acpSessionId, modelId }, { signal: AbortSignal.timeout(this.rpcTimeoutMs) });
        s.models = { ...s.models, currentModelId: modelId };
        this.emit(s, 'model_confirmed', { modelId });
      }
      s.switching = false;
      return this.snapshot(id);
    } catch (e) {
      s.models = previous.models; s.configOptions = previous.configOptions;
      if (authenticationError(e)) { s.loginRequired = true; this.clearPermissions(s, 'authentication_required'); }
      throw e;
    } finally { s.switching = false; s.switchConfirmed = false; delete s.previousModelState; }
  }
  async prompt(id, content, options = {}) {
    const s = this.get(id);
    // A retry is the documented reaction to a credential renewal window: the CLI
    // refreshes itself, so the login-required latch a first 401 set is released
    // before the same prompt is attempted again.
    if (options.retry) s.loginRequired = false;
    if (s.loginRequired || s.switching || !modelState(this.engine, s.models, s.configOptions).currentModelId) throw new Error('Select an advertised model after official CLI login before prompting');
    return super.prompt(id, content, options);
  }
}

/** Host supplies authenticated identity and a validated cwd on every create. No identity comes from model output. */
export class UnifiedManager {
  constructor({ workspaceRoot, stateDir, engines = {}, ownerIdentity, env = process.env, homeForIdentity, onEvent, ...managerOptions } = {}) {
    if (!workspaceRoot || !stateDir) throw new Error('Explicit workspaceRoot and stateDir required');
    this.workspaceRoot = resolve(workspaceRoot); this.stateDir = resolve(stateDir);
    this.engines = engines; this.ownerIdentity = ownerIdentity ? identity(ownerIdentity) : null;
    this.env = env; this.homeForIdentity = homeForIdentity; this.onEvent = onEvent; this.managerOptions = managerOptions;
    this.managers = new Map(); this.bindings = new Map(); this.homes = new Map(); this.creating = new Set();
    this.writes = Promise.resolve(); this.disposed = false; this.ready = this.restore();
  }
  async restore() {
    await mkdir(this.stateDir, { recursive: true, mode: 0o700 });
    // Pin the official-HOME owner across Host restarts, rather than merely per process.
    const ownerPath = join(this.stateDir, 'owner.json');
    if (this.ownerIdentity) {
      try {
        const existing = JSON.parse(await readFile(ownerPath, 'utf8'));
        if (identityKey(existing) !== identityKey(this.ownerIdentity)) throw new Error('Official HOME is bound to another owner identity');
      } catch (e) {
        if (e.code !== 'ENOENT') throw e;
        const { writeFile } = await import('node:fs/promises');
        try { await writeFile(ownerPath, JSON.stringify(this.ownerIdentity), { flag: 'wx', mode: 0o600 }); }
        catch (writeError) { if (writeError.code !== 'EEXIST' || identityKey(JSON.parse(await readFile(ownerPath, 'utf8'))) !== identityKey(this.ownerIdentity)) throw writeError; }
      }
    }
    try {
      for (const line of (await readFile(join(this.stateDir, 'homes.jsonl'), 'utf8')).split('\n')) {
        if (!line) continue;
        const record = JSON.parse(line); this.homes.set(record.home, record.identity);
      }
    } catch (e) { if (e.code !== 'ENOENT') throw e; }
    if (this.ownerIdentity) {
      for (const home of new Set([this.env.HOME, ...Object.values(this.engines).map(e => e.home)].filter(Boolean))) {
        const canonical = await realpath(home);
        const occupied = this.homes.get(canonical);
        if (occupied && occupied !== identityKey(this.ownerIdentity)) throw new Error('Official HOME is bound to another identity');
        this.homes.set(canonical, identityKey(this.ownerIdentity));
      }
    }
    try {
      for (const line of (await readFile(join(this.stateDir, 'bindings.jsonl'), 'utf8')).split('\n')) {
        if (!line) continue;
        let b; try { b = JSON.parse(line); } catch { continue; }
        this.bindings.set(b.id, b);
      }
    } catch (e) { if (e.code !== 'ENOENT') throw e; }
    for (const b of this.bindings.values()) await this.managerFor(b, b.engine);
  }
  async managerFor(who, engine) {
    engineDefinition(engine);
    const key = `${identityKey(who)}:${engine}`;
    if (this.managers.has(key)) return this.managers.get(key);
    // Cache the promise before resolving HOME to avoid parallel create races.
    const pending = (async () => {
      const config = this.engines[engine] ?? {};
      const isOwner = this.ownerIdentity && identityKey(who) === identityKey(this.ownerIdentity);
      const configuredHome = await this.homeForIdentity?.({ ...identity(who), engine });
      const home = configuredHome ?? (isOwner ? config.home ?? this.env.HOME : null);
      if (!home) throw new Error('An explicit independent official CLI HOME is required for this identity');
      const canonicalHome = await realpath(home);
      const occupied = this.homes.get(canonicalHome);
      if (occupied && occupied !== identityKey(who)) throw new Error('CLI HOME is already bound to another identity');
      this.homes.set(canonicalHome, identityKey(who));
      await appendFile(join(this.stateDir, 'homes.jsonl'), JSON.stringify({ home: canonicalHome, identity: identityKey(who) }) + '\n', { mode: 0o600 });
      const defaults = engineDefinition(engine);
      const directory = digest(identityKey(who));
      const manager = new EngineManager({ ...this.managerOptions,
        workspaceRoot: join(this.workspaceRoot, directory, engine), stateDir: join(this.stateDir, directory, engine),
        executable: config.executable ?? defaults.executable, args: config.args ?? defaults.args,
        env: cliEnvironment(canonicalHome, config.env ?? this.env),
        clientInfo: { name: 'dsh-unified-acp', version: '0.2.0' },
        onEvent: (event, s) => this.onEvent?.({ ...exposedEvent(event, engine, s.loginRequired), userId: who.userId, device: who.device, engine, dshSessionId: this.bindings.get(s.id)?.dshSessionId }),
      }, engine, (s, type) => {
        const b = this.bindings.get(s.id);
        if (!b) return;
        const models = s.loginRequired ? { availableModels: [], currentModelId: null } : modelState(engine, s.models, s.configOptions);
        const actual = models.availableModels.find(m => m.modelId === models.currentModelId);
        // Retain the last confirmed model binding after auth expiry; availability is independently hidden.
        if (actual && (b.modelId !== actual.modelId || b.displayName !== actual.name)) {
          b.modelId = actual.modelId; b.displayName = actual.name; this.persist(b);
        }
      });
      await manager.ready; return manager;
    })();
    this.managers.set(key, pending);
    try { return await pending; } catch (e) { this.managers.delete(key); throw e; }
  }
  persist(binding) {
    const line = JSON.stringify(binding) + '\n';
    this.writes = this.writes.then(() => appendFile(join(this.stateDir, 'bindings.jsonl'), line, { mode: 0o600 }));
    // Keep failures observable through flush/close, without unhandled rejection noise.
    this.writes.catch(() => {});
  }
  async create(input) {
    await this.ready;
    if (this.disposed) throw new Error('Manager stopped');
    const who = identity(input); const { engine, dshSessionId, cwd } = input;
    engineDefinition(engine);
    if (typeof dshSessionId !== 'string' || !dshSessionId.trim() || typeof cwd !== 'string' || !cwd.startsWith('/')) throw new Error('Host must supply dshSessionId and validated absolute cwd');
    const activeKey = JSON.stringify([identityKey(who), dshSessionId]);
    if (this.creating.has(activeKey) || [...this.bindings.values()].some(b => b.dshSessionId === dshSessionId && identityKey(b) === identityKey(who))) throw new Error('DSH session binding already exists and is immutable');
    this.creating.add(activeKey);
    try {
      const manager = await this.managerFor(who, engine);
      const id = randomUUID(); const canonicalCwd = await realpath(cwd);
      const binding = { id, dshSessionId, ...who, engine, cwd: canonicalCwd, modelId: null, displayName: null };
      this.bindings.set(id, binding); this.persist(binding);
      try {
        await manager.create({ id, cwd: canonicalCwd, metadata: binding });
      } catch (e) {
        if (authenticationError(e)) { const s = manager.sessions.get(id); if (s) s.loginRequired = true; e.code = 'LOGIN_REQUIRED'; }
        throw e;
      }
      await this.writes;
      return this.snapshot({ ...who, id });
    } finally { this.creating.delete(activeKey); }
  }
  async prepare(input) {
    try { return await this.create(input); }
    catch (e) {
      if (e.code !== 'LOGIN_REQUIRED') throw e;
      const who=identity(input);
      const binding=[...this.bindings.values()].find(b=>b.dshSessionId===input.dshSessionId && identityKey(b)===identityKey(who));
      if(binding)return this.snapshot({...who,id:binding.id});
      throw new Error('Authentication failure lost its durable session binding');
    }
  }
  async discover(input) { return this.prepare(input); }
  async bound(input) {
    await this.ready; const who = identity(input); const b = this.bindings.get(input.id);
    if (!b || identityKey(b) !== identityKey(who) || (input.dshSessionId && input.dshSessionId !== b.dshSessionId)) throw new Error('Session does not belong to this identity');
    return { b, manager: await this.managerFor(who, b.engine) };
  }
  async snapshot(input) {
    await this.ready;
    if (!input.id) {
      const who = identity(input);
      return Promise.all([...this.bindings.values()].filter(b => identityKey(b) === identityKey(who)).map(b => this.snapshot({ ...who, id: b.id })));
    }
    const { b, manager } = await this.bound(input);
    const value = manager.snapshot(b.id);
    return { ...value, ...b, pending: value.pending.map(p => ({ ...p, userId: b.userId, device: b.device, dshSessionId: b.dshSessionId })) };
  }
  async prompt(input, content = input.text, options = {}) { const { b, manager } = await this.bound(input); return manager.prompt(b.id, content, options); }
  async waitForTurn(input) { const { b, manager } = await this.bound(input); await manager.get(b.id).work; }
  async setModel(input) { const { b, manager } = await this.bound(input); await manager.setModel(b.id, input.modelId); await this.writes; return this.snapshot(input); }
  /**
   * Apply one reasoning-effort tier to a live idle Session of this identity.
   *
   * The Host selects both the model and its reasoning tier through this facade,
   * so the tier has to be routed to the owning engine exactly like setModel: the
   * per-engine manager owns the ACP `session/set_config_option` call. The tier
   * arrives as the second argument (matching prompt()) or in the input object.
   * @param input - identity plus the plugin session id.
   * @param effort - DSH reasoning-effort id.
   * @returns the refreshed snapshot carrying the confirmed config options.
   */
  async setEffort(input, effort = input.effort) {
    const { b, manager } = await this.bound(input);
    await manager.setEffort(b.id, effort);
    await this.writes;
    return this.snapshot(input);
  }
  async approve(input) { const { b, manager } = await this.bound(input); return manager.approve({ ...input, id: b.id }); }
  async cancel(input) { const { b, manager } = await this.bound(input); return manager.cancel(b.id); }
  async closeSession(input) { const { b, manager } = await this.bound(input); return manager.closeSession(b.id); }
  async close() { this.disposed = true; await this.ready; await Promise.all([...this.managers.values()].map(async m => (await m).close())); await this.writes; }
}
export { UnifiedManager as UnifiedMainChatManager };
