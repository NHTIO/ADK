import { passesSchema } from '../validation'
import { validator } from '@nhtio/validation'
import type { SandboxPolicy, DerivedRules } from '../types'

/** Policy boundary. `run` resolves on spawn and exposes live streams plus a later completion promise. */
export interface SandboxPolicyEnforcer {
  /** Whether this enforcer can enforce on the current platform. `false` (a browser tab, where SRT does not exist) raises `E_SANDBOX_UNSUPPORTED_ENV` at construction rather than degrading — a shim that enforces nothing reads as sandboxed. */
  isSupported(): boolean
  /** Whether this adapter adopted an already-enabled process-global sandbox rather than initializing it. */
  readonly adopted?: boolean
  /** Probe external prerequisites. A non-empty `errors` throws `E_SANDBOX_DEPENDENCY_MISSING`; `warnings` are surfaced through observability and are NOT fatal. */
  checkDependencies(): Promise<{ errors: string[]; warnings: string[] }>
  /**
   * Spawn under a narrowing policy; a non-zero exit is data, not a rejected promise.
   *
   * @remarks
   * When `op.signal` aborts, an implementation MUST terminate the spawned child (including a
   * child hidden behind a sandbox wrapper) and settle `completed`; it MUST NOT leave the child
   * running after the lifecycle owner has cancelled the invocation. The returned streams may end
   * as a consequence of termination, but `completed` remains the authoritative settlement signal.
   */
  run(op: {
    argv: string[]
    policy: SandboxPolicy
    correlationId: string
    cwd: string
    /**
     * The caller's own EXPLICIT environment values, applied LAST.
     *
     * @remarks
     * NOT the host-inheritance control. What a child inherits from the host is the ADAPTER's
     * decision, expressed as an allow-list the adapter owns (the Node/SRT one denies by default and
     * takes that allow-list at construction). This field is the other half of the picture: the
     * values the caller names itself. They may add names, or override inherited ones, and because
     * they are applied last they also win a collision with an allow-listed name.
     *
     * An adapter MUST NOT let `env` — or anything else — cause host variables BEYOND its allow-list
     * to reach the child. Concretely, it must not merge the rest of `process.env` back in on top,
     * and it must not treat the presence of `env` as a trigger to inherit more widely. Leaving these
     * semantics unstated is how the Node adapter came to spread the entire `process.env` into every
     * child while this field sat unused.
     */
    env?: Record<string, string>
    /**
     * Lifecycle cancellation for this child. Implementations must kill the spawned child and
     * settle `completed` when this signal aborts.
     */
    signal?: AbortSignal
  }): Promise<{
    stdout: ReadableStream<Uint8Array>
    stderr: ReadableStream<Uint8Array>
    /**
     * The child's terminal settlement. `signalCode` is the REAL signal that killed the child
     * (Node's `ChildProcess.signalCode`: `'SIGKILL'`, `'SIGTERM'`, …), and is OMITTED when the
     * child exited on its own. Additive and optional so an adapter that cannot surface it simply
     * leaves it off; a consumer must treat absence as "not signal-killed", never as a specific
     * signal.
     */
    completed: Promise<{ exitCode: number; failed: boolean; signalCode?: string }>
  }>
  /** Return the opaque derived snapshot used for drift validation. */
  effectivePolicy(): DerivedRules | undefined
  /** Retrieve diagnostics by correlation id, never by command text. */
  diagnosticsFor(correlationId: string): string[]
  /** Release what this enforcer OWNS. A no-op when it adopted a foreign sandbox — tearing down a manager we did not initialize would strip ACEs a host app depends on. */
  dispose(): Promise<void>
}

/** Duck-type schema. */
export const sandboxPolicyEnforcerSchema = validator
  .any()
  .required()
  .custom((value, helpers) => {
    if (
      value !== null &&
      value !== undefined &&
      typeof (value as any).isSupported === 'function' &&
      typeof (value as any).checkDependencies === 'function' &&
      typeof (value as any).run === 'function' &&
      typeof (value as any).effectivePolicy === 'function' &&
      typeof (value as any).diagnosticsFor === 'function' &&
      typeof (value as any).dispose === 'function'
    )
      return value
    return helpers.error('any.invalid')
  })

/**
 * Structural guard.
 * @param value - Candidate enforcer checked for its required policy methods.
 * @returns Whether all required enforcer methods are callable.
 */
export const implementsSandboxPolicyEnforcer = (value: unknown): value is SandboxPolicyEnforcer =>
  passesSchema(sandboxPolicyEnforcerSchema, value)
