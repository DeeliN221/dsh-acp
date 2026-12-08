import test from 'node:test';
import assert from 'node:assert/strict';
import { sessionPermission, autoAllows } from '../src/permission-policy.ts';
import type { PermissionKnobs } from '../src/permission-policy.ts';

test('a danger-full-access sandbox with an ask policy never auto-allows', () => {
  // The core `auto` preset is {sandbox:'danger-full-access', approval:'ask'}: the
  // sandbox widens the file surface but must not suppress the per-call prompt.
  assert.equal(autoAllows({ approval: 'ask', sandbox: 'danger-full-access' }), false);
});

test('the never approval policy still auto-allows', () => {
  assert.equal(autoAllows({ approval: 'never', sandbox: 'danger-full-access' }), true);
  assert.equal(autoAllows({ approval: 'never', sandbox: null }), true);
});

test('a restricted sandbox keeps the approval path', () => {
  assert.equal(autoAllows({ approval: 'never', sandbox: 'read-only' }), false);
  assert.equal(autoAllows({ approval: 'never', sandbox: 'workspace-write' }), false);
  assert.equal(autoAllows({ approval: 'ask', sandbox: 'workspace-write' }), false);
});

test('absent or unknown knobs fall back to the approval path', () => {
  assert.equal(autoAllows({ approval: null, sandbox: 'danger-full-access' }), false);
  // A preset that never wrote either knob: the fold reports no permission at all.
  assert.equal(autoAllows({} as PermissionKnobs), false);
  assert.equal(autoAllows(undefined), false);
});

test('sessionPermission folds the last approval policy and sandbox mode', () => {
  const events = [
    { type: 'approval/policy', data: { policy: 'ask' } },
    { type: 'sandbox/mode', data: { mode: 'workspace-write' } },
    { type: 'approval/policy', data: { policy: 'never' } },
    { type: 'sandbox/mode', data: { mode: 'danger-full-access' } },
    { type: 'sandbox/mode', data: { mode: 42 } },
    { type: 'approval/policy', data: { policy: 'sometimes' } },
  ];
  assert.deepEqual(sessionPermission(events), { approval: 'never', sandbox: 'danger-full-access' });
  assert.deepEqual(sessionPermission(), { approval: null, sandbox: null });
});
