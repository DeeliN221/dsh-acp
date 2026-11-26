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

/**
 * Whether the session's preset grants the subscription CLI's tool calls without
 * asking: a `never` approval policy or a `danger-full-access` sandbox matches
 * native behaviour, where such tools run without a prompt.
 *
 * @param {{approval: 'ask'|'never'|null, sandbox: string|null}} knobs - {@link sessionPermission} output.
 * @returns {boolean} true when CLI permission requests should be granted once automatically.
 */
export function autoAllows(knobs) {
  return knobs?.approval === 'never' || knobs?.sandbox === 'danger-full-access';
}
