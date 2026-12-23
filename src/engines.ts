import { subscriptionEnvironment } from './manager.ts';

/** One engine's launch definition: the CLI to spawn and the model-family filter. */
export interface EngineDefinition {
  executable: string;
  args: string[];
  family: RegExp;
}

export const ENGINES = Object.freeze({
  // agy（Antigravity ACP 1.5.20 起）已同时公布 Gemini 与转售的 Claude，旧值 /gemini/i
  // 会把 claude-opus-5-5 / claude-sonnet-5-5 挡在目录外。基线只放行引擎实际公布的模型，
  // 隐藏某个模型是部署策略，写在 profile 的 engines.<engine>.models 里。
  agy: Object.freeze({ executable: 'agy', args: ['acp'], family: /./ }),
  // Copilot 订阅会同时提供 Claude / GPT / Gemini 等多家模型；旧值 /claude/i 会把
  // 清单里非 Claude 的条目全部过滤掉（用户看到只有 4 个）。这里放行引擎实际公布的全部模型。
  copilot: Object.freeze({ executable: 'copilot', args: ['--acp', '--stdio'], family: /./ }),
}) satisfies Record<string, EngineDefinition>;

/** One registered engine key. */
export type EngineId = keyof typeof ENGINES;

export function engineDefinition(engine: string): EngineDefinition {
  if (!Object.hasOwn(ENGINES, engine)) throw new Error('Unknown engine');
  // `hasOwn` above admits only registered keys; the cast names that guarantee.
  return ENGINES[engine as EngineId];
}

/** One leaf value of an ACP select config option (or a nested group entry). */
export interface ConfigSelectItem {
  /** Value id an engine accepts; only a leaf value carries one. */
  value?: string;
  /** Display label. */
  name?: string;
  /** Optional description carried beside the label. */
  description?: string | null;
  /** Nested values when this item groups them. */
  options?: readonly ConfigSelectItem[];
}

/** A flattened leaf of {@link selectOptions}: the id the engine accepts plus its label. */
export interface ConfigSelectValue {
  value: string;
  name: string;
  description?: string | null;
}

/** One ACP session config option this bridge exposes and rewrites. */
export interface ConfigOption extends ConfigSelectItem {
  id: string;
  type: string;
  category?: string | null;
  /** Engine-selected value; a snapshot rewrites it to null when the selection was filtered out. */
  currentValue?: string | boolean | null;
}

export function selectOptions(options: readonly ConfigSelectItem[] = []): readonly ConfigSelectValue[] {
  return options.flatMap(option => Array.isArray(option.options)
    ? selectOptions(option.options)
    // A flattened item is a leaf value: it carries the id the engine accepts.
    : [option as ConfigSelectValue]);
}
export function modelOption(configOptions: readonly ConfigOption[] = []): ConfigOption | undefined {
  return configOptions.find(option => option.type === 'select' && (option.category === 'model' || (!option.category && option.id === 'model')));
}
/**
 * Per-instance model visibility policy.
 *
 * The bundled `family` regex below is the engine's baseline filter and must stay
 * that way: this plugin ships as a build artefact, so a policy baked into it is
 * lost the moment a new build lands. A deployment therefore states its policy in
 * its own profile config instead (`engines.<engine>.models` or `policyFile`),
 * which lives outside the package and survives every upgrade.
 *
 * Patterns are case-insensitive globs matched against `"<modelId> <displayName>"`;
 * `*` is the only wildcard and a bare pattern is a substring match, so
 * `"haiku"` hides `claude-haiku-4.5 Claude Haiku 4.5`.
 */
const PATTERN_LIMIT = 128;
const UNSAFE_PATTERN = /[\u0000-\u001f\\]/;
const MAX_PATTERNS = 64;

/** Compiled allow/deny patterns for one engine. */
export interface CompiledModelPolicy {
  allow: RegExp[];
  deny: RegExp[];
}

/** Active per-engine visibility policy, keyed by engine id. */
export type ModelPolicy = Record<string, CompiledModelPolicy>;

/** One engine entry as written in profile config: either `models: {...}` or the lists directly. */
interface ModelPolicyEntry {
  models?: { allow?: unknown; deny?: unknown } | null;
  allow?: unknown;
  deny?: unknown;
}

let modelPolicy: ModelPolicy = Object.create(null);

function compilePattern(pattern: unknown): RegExp {
  if (typeof pattern !== 'string' || !pattern.trim()) throw new Error('model policy pattern must be a non-empty string');
  const trimmed = pattern.trim();
  if (trimmed.length > PATTERN_LIMIT || UNSAFE_PATTERN.test(trimmed)) throw new Error(`unsupported model policy pattern: ${trimmed}`);
  const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(escaped, 'i');
}

function compileList(list: unknown, engine: string, field: string): RegExp[] {
  if (list === undefined || list === null) return [];
  if (!Array.isArray(list)) throw new Error(`engines.${engine}.models.${field} must be an array`);
  if (list.length > MAX_PATTERNS) throw new Error(`engines.${engine}.models.${field} has too many patterns`);
  return list.map((pattern: unknown) => compilePattern(pattern));
}

/**
 * Normalize a policy description into compiled patterns, rejecting unknown engines.
 *
 * @param source - policy description, untyped profile JSON.
 * @returns compiled allow/deny patterns per engine.
 */
export function normalizeModelPolicy(source: Record<string, unknown> = {}): ModelPolicy {
  const out: ModelPolicy = Object.create(null);
  for (const [engine, value] of Object.entries(source ?? {})) {
    if (!Object.hasOwn(ENGINES, engine)) throw new Error(`unknown engine in model policy: ${engine}`);
    // A deployment may write `models: {...}` (preferred) or the lists directly.
    const entry = (value ?? {}) as ModelPolicyEntry;
    const lists = entry.models ?? entry;
    out[engine] = { allow: compileList(lists.allow, engine, 'allow'), deny: compileList(lists.deny, engine, 'deny') };
  }
  return out;
}

/** Install the active policy. Call with `{}` to fall back to the bundled baseline. */
export function setModelPolicy(source: Record<string, unknown> = {}): ModelPolicy {
  modelPolicy = normalizeModelPolicy(source);
  return modelPolicy;
}

export function activeModelPolicy(): ModelPolicy { return modelPolicy; }

/**
 * Parse a shared policy file. JSON on purpose: this package has no YAML
 * dependency, and a JSON file is what a single `cp`/`scp` publishes.
 *
 * @param text - file contents
 * @returns the same shape `policyFile` accepts
 */
export function parseModelPolicyFile(text: string): { engines: Record<string, unknown> } {
  let parsed: unknown;
  try { parsed = JSON.parse(text); }
  // `JSON.parse` throws a SyntaxError; keep its message verbatim.
  catch (error) { throw new Error(`model policy file is not valid JSON: ${(error as Error).message}`); }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('model policy file must contain a JSON object');
  // JSON boundary: the declaration may nest its engines or be the engine map itself.
  const document = parsed as { engines?: unknown };
  const engines = document.engines ?? document;
  if (engines === null || typeof engines !== 'object' || Array.isArray(engines)) throw new Error('model policy file must contain an "engines" object');
  return { engines: engines as Record<string, unknown> };
}

export function allowedModel(engine: string, id: string, name: string = ''): boolean {
  const text = `${id} ${name}`;
  if (!engineDefinition(engine).family.test(text)) return false;
  const policy = modelPolicy[engine];
  if (!policy) return true;
  if (policy.deny.some(pattern => pattern.test(text))) return false;
  if (policy.allow.length > 0 && !policy.allow.some(pattern => pattern.test(text))) return false;
  return true;
}
/** The reasoning-effort select an engine exposes (agy: thought_level, copilot: reasoning_effort). */
export function effortOption(configOptions: readonly ConfigOption[] = []): ConfigOption | undefined {
  return configOptions.find(option => option.type === 'select'
    && (option.category === 'thought_level' || option.id === 'reasoning_effort' || option.id === 'thought_level'));
}
export function effortIds(configOptions: readonly ConfigOption[] = []): string[] {
  const option = effortOption(configOptions);
  return selectOptions(option?.options ?? []).map(value => value.value);
}
/** One reasoning tier an engine advertises, ready for the Host model picker. */
export interface EffortTier {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
}
/** The reasoning tiers an engine advertises, with the engine's own labels. */
export function effortTiers(configOptions: readonly ConfigOption[] = []): EffortTier[] {
  return selectOptions(effortOption(configOptions)?.options ?? []).map(value => ({
    id: value.value,
    name: value.name || value.value,
    ...(typeof value.description === 'string' && value.description !== '' ? { description: value.description } : {}),
  }));
}
/** The engine's current reasoning tier when it names one of its advertised tiers. */
export function currentEffort(configOptions: readonly ConfigOption[] = []): string | undefined {
  const current = effortOption(configOptions)?.currentValue;
  return typeof current === 'string' && effortIds(configOptions).includes(current) ? current : undefined;
}
/**
 * Map a DSH reasoning-effort id onto the values this engine actually offers.
 * `max` degrades to `xhigh` and `minimal` to `low` when the engine omits them.
 * @returns the engine value, or undefined when the engine offers no equivalent.
 */
export function normalizeEffort(configOptions: readonly ConfigOption[], effort: string): string | undefined {
  const ids = effortIds(configOptions);
  if (ids.length === 0) return undefined;
  if (ids.includes(effort)) return effort;
  const alias: Record<string, string> = { max: 'xhigh', minimal: 'low' };
  const mapped = alias[effort];
  return mapped !== undefined && ids.includes(mapped) ? mapped : undefined;
}

export function filterConfig(engine: string, options: readonly ConfigOption[] = []): ConfigOption[] {
  const filter = (items: readonly ConfigSelectItem[]): ConfigSelectItem[] => items.flatMap(item => {
    if (Array.isArray(item.options)) {
      const children = filter(item.options);
      return children.length ? [{ ...item, options: children }] : [];
    }
    // A flattened item is a leaf value: it carries the id the engine accepts.
    const value = item as ConfigSelectValue;
    return allowedModel(engine, value.value, value.name) ? [{ ...item }] : [];
  });
  return options.map(option => {
    if (option !== modelOption(options)) return { ...option };
    const filtered = filter(option.options ?? []);
    const current = selectOptions(filtered).some(value => value.value === option.currentValue) ? option.currentValue : null;
    return { ...option, currentValue: current, options: filtered };
  });
}

/** One model an engine advertised in its ACP session. */
export interface ModelCatalogEntry {
  modelId: string;
  name?: string;
}

/** The `models` payload of an ACP `session_ready` event or snapshot. */
export interface ModelCatalog {
  availableModels?: readonly ModelCatalogEntry[];
  currentModelId?: string | null;
}

/** The visible model catalog plus the confirmed selection, if it is still advertised. */
export interface ModelState {
  availableModels: ModelCatalogEntry[];
  currentModelId: string | null | undefined;
}

export function modelState(engine: string, models: ModelCatalog | null | undefined, configOptions: readonly ConfigOption[] = []): ModelState {
  const option = modelOption(configOptions);
  const availableModels: ModelCatalogEntry[] = option
    ? selectOptions(option.options ?? []).filter(model => allowedModel(engine, model.value, model.name)).map(model => ({ modelId: model.value, name: model.name }))
    : (models?.availableModels ?? []).filter(model => allowedModel(engine, model.modelId, model.name));
  // 引擎可能用同一个 id 公布多个条目（copilot 会给出两个 auto），按 id 去重后再进目录。
  const uniqueModels = availableModels.filter((model, index, all) => all.findIndex(other => other.modelId === model.modelId) === index);
  const actual = option?.currentValue ?? models?.currentModelId;
  // A model id is a select value; non-model options never reach this branch.
  const currentModelId = (uniqueModels.some(model => model.modelId === actual) ? actual : null) as string | null | undefined;
  return { availableModels: uniqueModels, currentModelId };
}
export function cliEnvironment(home: string, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  if (typeof home !== 'string' || !home.startsWith('/')) throw new Error('CLI HOME must be an explicit absolute directory');
  const out: Record<string, string> = subscriptionEnvironment(env);
  // HOME is the only credential/config discovery root. Never inherit the host's alternate roots.
  for (const key of ['USERPROFILE', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME']) delete out[key];
  out.HOME = home;
  out.USERPROFILE = home;
  out.XDG_CONFIG_HOME = `${home}/.config`;
  out.XDG_DATA_HOME = `${home}/.local/share`;
  return out;
}
export function authenticationError(error: unknown): boolean {
  // Engine/Host failures arrive as Errors, wire text, or bare values.
  const failure = error as { message?: unknown } | null | undefined;
  return /auth(?:entication|orization)?|unauthori[sz]ed|not logged|log[ -]?in|sign[ -]?in|credential|token.*expir|待登录/i.test(String(failure?.message ?? error));
}
