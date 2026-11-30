import { subscriptionEnvironment } from './manager.mjs';

export const ENGINES = Object.freeze({
  agy: Object.freeze({ executable: 'agy', args: ['acp'], family: /gemini/i }),
  // Copilot 订阅会同时提供 Claude / GPT / Gemini 等多家模型；旧值 /claude/i 会把
  // 清单里非 Claude 的条目全部过滤掉（用户看到只有 4 个）。这里放行引擎实际公布的全部模型。
  copilot: Object.freeze({ executable: 'copilot', args: ['--acp', '--stdio'], family: /./ }),
});
export function engineDefinition(engine) {
  if (!Object.hasOwn(ENGINES, engine)) throw new Error('Unknown engine');
  return ENGINES[engine];
}
export function selectOptions(options = []) {
  return options.flatMap(o => Array.isArray(o.options) ? selectOptions(o.options) : [o]);
}
export function modelOption(configOptions = []) {
  return configOptions.find(o => o.type === 'select' && (o.category === 'model' || (!o.category && o.id === 'model')));
}
export function allowedModel(engine, id, name = '') {
  return engineDefinition(engine).family.test(`${id} ${name}`);
}
export function filterConfig(engine, options = []) {
  const filter = items => items.flatMap(o => {
    if (Array.isArray(o.options)) {
      const children = filter(o.options);
      return children.length ? [{ ...o, options: children }] : [];
    }
    return allowedModel(engine, o.value, o.name) ? [{ ...o }] : [];
  });
  return options.map(o => {
    if (o !== modelOption(options)) return { ...o };
    const filtered = filter(o.options ?? []);
    const current = selectOptions(filtered).some(v => v.value === o.currentValue) ? o.currentValue : null;
    return { ...o, currentValue: current, options: filtered };
  });
}
export function modelState(engine, models, configOptions = []) {
  const option = modelOption(configOptions);
  const availableModels = option
    ? selectOptions(option.options ?? []).filter(o => allowedModel(engine, o.value, o.name)).map(o => ({ modelId: o.value, name: o.name }))
    : (models?.availableModels ?? []).filter(o => allowedModel(engine, o.modelId, o.name));
  const actual = option?.currentValue ?? models?.currentModelId;
  return { availableModels, currentModelId: availableModels.some(m => m.modelId === actual) ? actual : null };
}
export function cliEnvironment(home, env = process.env) {
  if (typeof home !== 'string' || !home.startsWith('/')) throw new Error('CLI HOME must be an explicit absolute directory');
  const out = subscriptionEnvironment(env);
  // HOME is the only credential/config discovery root. Never inherit the host's alternate roots.
  for (const key of ['USERPROFILE', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME']) delete out[key];
  out.HOME = home;
  out.USERPROFILE = home;
  out.XDG_CONFIG_HOME = `${home}/.config`;
  out.XDG_DATA_HOME = `${home}/.local/share`;
  return out;
}
export function authenticationError(error) {
  return /auth(?:entication|orization)?|unauthori[sz]ed|not logged|log[ -]?in|sign[ -]?in|credential|token.*expir|待登录/i.test(String(error?.message ?? error));
}
