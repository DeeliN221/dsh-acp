/**
 * Read the session's effective permission knobs from its durable log.
 *
 * The ACP driver is an external execution engine: the DSH agent loop never runs,
 * so nothing else enforces the session's permission preset for the subscription
 * CLI's own tool calls. Reading the last `approval/policy` and `sandbox/mode`
 * written by the core permission presets keeps subscriptions aligned with what
 * the same preset means for native tools.
 *
 * @param {readonly {type: string, data?: any}[]} events - durable session events in order.
 * @returns {{approval: 'ask'|'never'|null, sandbox: string|null}} last knob values.
 */
export function sessionPermission(events = []) {
  let approval = null, sandbox = null;
  for (const event of events) {
    if (event?.type === 'approval/policy' && (event.data?.policy === 'ask' || event.data?.policy === 'never')) approval = event.data.policy;
    else if (event?.type === 'sandbox/mode' && typeof event.data?.mode === 'string') sandbox = event.data.mode;
  }
  return { approval, sandbox };
}

/** Sandbox modes that bound where writes land; a preset using one is not unrestricted. */
const RESTRICTED_SANDBOX = new Set(['read-only', 'workspace-write']);

/**
 * Whether the session's preset grants the subscription CLI's tool calls without
 * asking. Only the `never` approval policy qualifies, and only while the sandbox
 * carries no write restriction: a `danger-full-access` sandbox alone still
 * prompts native tools — the core `auto` preset is exactly
 * `{sandbox: 'danger-full-access', approval: 'ask'}` — so it must not silence the
 * CLI's requests either, and a restricted session must keep re-checking because
 * the CLI runs outside the native sandbox.
 *
 * @param {{approval: 'ask'|'never'|null, sandbox: string|null}} knobs - {@link sessionPermission} output.
 * @returns {boolean} true when CLI permission requests should be granted once automatically.
 */
export function autoAllows(knobs) {
  if (knobs?.approval !== 'never') return false;
  return !RESTRICTED_SANDBOX.has(knobs?.sandbox);
}
