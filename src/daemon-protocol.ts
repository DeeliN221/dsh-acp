import type { HostEvent } from './unified-manager.ts';

/** One HostEvent tagged with daemon sequence and turn metadata for restart replay. */
export interface DaemonHostEvent extends HostEvent {
  daemonSeq?: number;
  daemonTurnId?: number;
}

/** Wire message: client -> daemon RPC invocation. */
export interface DaemonRpcRequest {
  readonly kind: 'rpc';
  readonly reqId: number;
  readonly method: string;
  readonly params?: unknown;
}

/** Wire message: daemon -> client RPC reply. */
export type DaemonRpcResponse =
  | { readonly kind: 'res'; readonly reqId: number; readonly ok: true; readonly result: unknown }
  | { readonly kind: 'res'; readonly reqId: number; readonly ok: false; readonly error: { readonly message: string; readonly code?: unknown } };

/** Wire message: daemon -> client pushed session event. */
export interface DaemonEventEnvelope {
  readonly kind: 'event';
  readonly seq: number;
  readonly turnId?: number;
  readonly event: DaemonHostEvent;
}

export type DaemonServerMessage = DaemonRpcResponse | DaemonEventEnvelope;

/** Summary of an active or unacknowledged turn held by the daemon. */
export interface DaemonActiveTurn {
  readonly id: string;
  readonly dshSessionId: string;
  readonly userId: string;
  readonly device: string;
  readonly engine: string;
  readonly turnId: number;
  readonly running: boolean;
  readonly lastSeq: number;
  readonly ackedSeq: number;
  readonly startedAt: number;
  readonly finishedAt?: number;
}

/** Buffered event slice replayed to a re-attaching DSH Host after restart. */
export interface DaemonTurnReplay {
  readonly id: string;
  readonly turnId: number;
  readonly running: boolean;
  readonly lastSeq: number;
  readonly events: ReadonlyArray<{ readonly seq: number; readonly event: DaemonHostEvent }>;
  readonly pendingPermissions: readonly DaemonHostEvent[];
}
