/**
 * Read the session's effective permission knobs from its durable log.
 *
 * The ACP driver is an external execution engine: the DSH agent loop never runs,
 * so nothing else enforces the session's permission preset for the subscription
 * CLI's own tool calls. Reading the last `approval/policy` and `sandbox/mode`
 * written by the core permission presets keeps subscriptions aligned with what
 * the same preset means for native tools.
 */

/** One durable session event, as far as this fold reads it. */
export interface PermissionEvent {
  type: string;
  /** Open-ended event payload: the two knobs below live in plugin-written events. */
  data?: unknown;
}

/** The session preset's effective permission knobs. */
export interface PermissionKnobs {
  approval: 'ask' | 'never' | null;
  sandbox: string | null;
}

/**
 * Fold the last `approval/policy` and `sandbox/mode` values out of a session log.
 *
 * @param events - durable session events in order.
 * @returns last knob values.
 */
export function sessionPermission(events: readonly PermissionEvent[] = []): PermissionKnobs {
  let approval: PermissionKnobs['approval'] = null, sandbox: string | null = null;
  for (const event of events) {
    if (event?.type === 'approval/policy') {
      // Plugin payload: `{policy: 'ask' | 'never'}`.
      const policy = (event.data as { policy?: unknown } | null | undefined)?.policy;
      if (policy === 'ask' || policy === 'never') approval = policy;
    } else if (event?.type === 'sandbox/mode') {
      // Plugin payload: `{mode: <sandbox mode id>}`.
      const mode = (event.data as { mode?: unknown } | null | undefined)?.mode;
      if (typeof mode === 'string') sandbox = mode;
    }
  }
  return { approval, sandbox };
}

/** Sandbox modes that bound where writes land; a preset using one is not unrestricted. */
const RESTRICTED_SANDBOX: ReadonlySet<string | null | undefined> = new Set(['read-only', 'workspace-write']);

/**
 * Whether the session's preset grants the subscription CLI's tool calls without
 * asking. Only the `never` approval policy qualifies, and only while the sandbox
 * carries no write restriction: a `danger-full-access` sandbox alone still
 * prompts native tools — the core `auto` preset is exactly
 * `{sandbox: 'danger-full-access', approval: 'ask'}` — so it must not silence the
 * CLI's requests either, and a restricted session must keep re-checking because
 * the CLI runs outside the native sandbox.
 *
 * @param knobs - {@link sessionPermission} output.
 * @returns true when CLI permission requests should be granted once automatically.
 */
export function autoAllows(knobs: PermissionKnobs | null | undefined): boolean {
  if (knobs?.approval !== 'never') return false;
  return !RESTRICTED_SANDBOX.has(knobs?.sandbox);
}
