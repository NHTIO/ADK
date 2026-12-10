import { isError, isInstanceOf } from '@nhtio/adk/guards'
import { validateIsolatedServiceOptions } from './validation'
import { decodeArgument, encodeArgument, fromWireError } from './codec'
import { E_ISOLATED_CRASHED, E_ISOLATED_TERMINATED, E_ISOLATION_READY_TIMEOUT } from './exceptions'
import {
  HostEndpoint,
  nextCorrelationId,
  type HostcallHandler,
  type HostcallQuotas,
} from './protocol'
import {
  emitIsolationReport,
  hasIsolationHook,
  type IsolationObservabilityHooks,
} from './observability'
import type { CrashPolicy } from './crash_policy'
import type { IsolationDecodeLimits } from './codec'
import type {
  CodecMode,
  CrashInfo,
  IsolatedEventListener,
  IsolatedFacade,
  IsolatedServiceSpec,
  IsolationTransport,
} from './types'

/** Options accepted by {@link createIsolatedService}. */
export interface IsolatedServiceOptions extends IsolationObservabilityHooks {
  /** Max time to wait for the guest's `ready` envelope after `transport.connect()` resolves. Default
   *  `30_000`. Rejects the pending `connect`/first call with `E_ISOLATION_READY_TIMEOUT`. */
  readyTimeoutMs?: number
  /** Grace period `dispose()` gives the guest to exit cleanly after `shutdown` before forcing
   *  `transport.terminate()`. Default `2000`. */
  disposeGraceMs?: number
  /** Opt-in automatic recovery: on a transport-reported crash, consult `policy.record()` and `recycle()`
   *  automatically when it returns `'respawn'`. Default: not set (crashes are surfaced, never auto-healed). */
  autoRespawn?: { policy: CrashPolicy }
  /** Classes to register with `@nhtio/encoder`'s custom-encodable round-trip on this side. */
  encodables?: ReadonlyArray<{ readonly name: string }>
  /** Resource ceilings for decoding incoming values. */
  decodeLimits?: IsolationDecodeLimits
  /** Permitted guest-to-host capability handlers. */
  hostcallHandlers?: ReadonlyMap<string, HostcallHandler>
  /** Resolved quotas enforced for guest-to-host calls. */
  hostcallQuotas?: HostcallQuotas
  /** Producer-side argument/result byte cap. */
  maxHostcallBytes?: number
  /** Callback proxy mode. Defaults to `async`. Unsupported transports and environments reject `sync` before connecting.
   * In sync mode, an asynchronous host callback is awaited on the host before writing its result. */
  callbacks?: 'async' | 'sync'
  /** Maximum encoded synchronous callback result size in bytes. Default 1 MiB (1,048,576 bytes). */
  syncCallbackMaxBytes?: number
  /** Maximum time a synchronous callback waits for its result, in milliseconds. Default 30,000. */
  syncCallbackTimeoutMs?: number
  /** Maximum callbacks registered by one call. Default 100. */
  maxCallbacksPerCall?: number
  /** Maximum concurrent callback invocations per service. Default 100. */
  maxInFlightCallbacks?: number
}

/** Lifecycle state of an {@link IsolatedService}. */
export type IsolatedServiceState = 'starting' | 'ready' | 'crashed' | 'disposed'

/** The host-side handle `createIsolatedService` returns. */
export interface IsolatedService<S extends IsolatedServiceSpec> {
  /** The callable facade — one function per declared method/stream. */
  readonly api: IsolatedFacade<S>
  /** Subscribe to a declared event channel. Returns an unsubscribe function. Subscriptions survive
   *  `recycle()` (the same underlying map is reused across guest respawns). */
  on<K extends keyof S['events'] & string>(channel: K, fn: IsolatedEventListener<S, K>): () => void
  /** Subscribe to crash notifications. Returns an unsubscribe function. */
  onCrash(fn: (info: CrashInfo) => void): () => void
  /** Current lifecycle state. */
  readonly state: IsolatedServiceState
  /** Send `shutdown`, wait up to `disposeGraceMs` for the guest to exit on its own, then force
   *  `transport.terminate()` regardless. Idempotent past the first call. */
  dispose(): Promise<void>
  /** Terminate the current guest and reconnect through the same `transport.connect()`. Object identity
   *  and `.on(...)` subscriptions survive; in-flight calls/streams reject with `E_ISOLATED_TERMINATED`. */
  recycle(): Promise<void>
}

const codecModeFor = (declared: CodecMode | undefined): CodecMode | undefined => declared

/**
 * Build an {@link IsolatedService} over `transport` for `spec`. Connection + the first `ready` handshake
 * begin immediately (fire-and-forget internally); calls made before `ready` queue inside the underlying
 * {@link HostEndpoint} and flush in order once it arrives.
 *
 * @param spec - Declared service methods, streams, and events.
 * @param transport - Guest connection and lifecycle transport.
 * @param options - Host lifecycle, codec, callback, and observability settings.
 * @returns A service handle exposing the facade and lifecycle controls.
 * @throws {@link @nhtio/adk/batteries/isolation!E_INVALID_ISOLATION_OPTIONS} when `options` fails
 *   validation.
 */
export const createIsolatedService = <S extends IsolatedServiceSpec>(
  spec: S,
  transport: IsolationTransport,
  options?: IsolatedServiceOptions
): IsolatedService<S> => {
  const resolved = validateIsolatedServiceOptions(options)
  if (resolved.callbacks === 'sync') {
    if (typeof SharedArrayBuffer === 'undefined' || !transport.supportsSyncCallbacks) {
      throw new Error(
        'Synchronous isolation callbacks require SharedArrayBuffer and a supporting transport (browser Workers also require crossOriginIsolated)'
      )
    }
  }
  const readyTimeoutMs = resolved.readyTimeoutMs ?? 30_000
  const disposeGraceMs = resolved.disposeGraceMs ?? 2000

  let spawnCount = 0
  let state: IsolatedServiceState = 'starting'
  let endpoint: HostEndpoint | undefined
  let disposed = false
  let unsubscribeCrash: (() => void) | undefined

  const eventListeners = new Map<string, Set<(payload: unknown) => void>>()
  const crashListeners = new Set<(info: CrashInfo) => void>()
  const inFlightStreamCancels = new Set<() => void>()
  const callbacks = new Map<string, Map<string, (...args: unknown[]) => unknown>>()
  const syncBuffers = new Map<string, SharedArrayBuffer>()
  let inFlightCallbacks = 0
  const pendingCallbacks = new Map<string, Map<string, () => void>>()
  const releaseCallbacks = (callId: string): void => {
    callbacks.delete(callId)
    syncBuffers.delete(callId)
    const pending = pendingCallbacks.get(callId)
    pendingCallbacks.delete(callId)
    for (const reject of pending?.values() ?? []) reject()
  }
  const releaseAllCallbacks = (): void => {
    for (const callId of callbacks.keys()) releaseCallbacks(callId)
  }

  const emitReport = (
    phase: Parameters<typeof emitIsolationReport>[1],
    extra?: Parameters<typeof emitIsolationReport>[3]
  ): void => emitIsolationReport(resolved, phase, { serviceName: spec.name, spawnCount }, extra)

  /** Resolves once the current guest connection is `ready` (or rejects on timeout/crash-before-ready). */
  let connectPromise: Promise<void> = Promise.resolve()

  const connect = (): Promise<void> => {
    spawnCount += 1
    state = 'starting'
    emitReport('spawn:start')
    const startedAt = Date.now()
    connectPromise = (async () => {
      const port = await transport.connect()
      endpoint = new HostEndpoint(
        port,
        {
          onReady: () => {
            // The guest's `encoderAvailable` flag only matters to the guest's own `toWireError` rich-path
            // decision (see serve.ts) — the host only ever DECODES wire errors (`fromWireError`), which
            // self-describes via `WireError.nhtio` being present or absent, so nothing here needs to track
            // it.
            state = 'ready'
          },
          onCallback: (id, callId, cbId, args) => {
            const ep = endpoint!
            let settled = false
            const reply = (result: Parameters<HostEndpoint['callbackResult']>[1]): void => {
              if (settled) return
              settled = true
              pendingCallbacks.get(callId)?.delete(id)
              const buffer = syncBuffers.get(callId)
              if (!buffer) {
                ep.callbackResult(id, result)
                return
              }
              void (async () => {
                const header = new Int32Array(buffer, 0, 2)
                const payload = new Uint8Array(buffer, 8)
                let status = 1
                let bytes: Uint8Array
                try {
                  if (!result.ok) throw new Error(result.error.message)
                  const encoder = await import('@nhtio/encoder')
                  bytes = new TextEncoder().encode(encoder.encode(result.value as never))
                  if (bytes.length > payload.length)
                    throw new Error('Synchronous callback result exceeds syncCallbackMaxBytes')
                } catch (error) {
                  status = 2
                  bytes = new TextEncoder().encode(isError(error) ? error.message : String(error))
                  bytes = bytes.subarray(0, payload.length)
                }
                payload.set(bytes)
                Atomics.store(header, 1, bytes.length)
                if (Atomics.compareExchange(header, 0, 0, status) === 0) Atomics.notify(header, 0)
              })()
            }
            const owned = callbacks.get(callId)?.has(cbId) ?? false
            if (owned) {
              let pending = pendingCallbacks.get(callId)
              if (!pending) pendingCallbacks.set(callId, (pending = new Map()))
              pending.set(id, () =>
                reply({
                  ok: false,
                  error: {
                    name: 'Error',
                    message: 'Isolation callback has been released',
                  },
                })
              )
            }
            void (async () => {
              try {
                const fn = callbacks.get(callId)?.get(cbId)
                if (!owned || !fn) throw new Error('Isolation callback has been released')
                if (inFlightCallbacks >= (resolved.maxInFlightCallbacks ?? 100))
                  throw new Error('Isolation callback concurrency limit exceeded')
                inFlightCallbacks += 1
                try {
                  const decoded = await Promise.all(
                    args.map((arg) =>
                      decodeArgument(arg, undefined, 'callback argument', resolved.decodeLimits)
                    )
                  )
                  const result = await fn(...decoded)
                  const sanitizeReturnedErrors = (
                    value: unknown,
                    seen = new WeakMap<object, unknown>()
                  ): unknown => {
                    if (isError(value)) {
                      return { name: value.name, message: value.message }
                    }
                    if (value === null || typeof value !== 'object') return value
                    const prior = seen.get(value)
                    if (prior) return prior
                    const isMap = (() => {
                      try {
                        Map.prototype.has.call(value, value)
                        return true
                      } catch {
                        return false
                      }
                    })()
                    const isSet =
                      !isMap &&
                      (() => {
                        try {
                          Set.prototype.has.call(value, value)
                          return true
                        } catch {
                          return false
                        }
                      })()
                    const entries: Array<[PropertyKey, unknown]> = []
                    if (isMap) {
                      let changed = false
                      const clone = new Map<unknown, unknown>()
                      seen.set(value, clone)
                      for (const [key, entry] of Map.prototype.entries.call(value) as MapIterator<
                        [unknown, unknown]
                      >) {
                        const nextKey = sanitizeReturnedErrors(key, seen)
                        const nextEntry = sanitizeReturnedErrors(entry, seen)
                        changed ||= nextKey !== key || nextEntry !== entry
                        clone.set(nextKey, nextEntry)
                      }
                      if (!changed) seen.set(value, value)
                      return changed ? clone : value
                    }
                    if (isSet) {
                      let changed = false
                      const clone = new Set<unknown>()
                      seen.set(value, clone)
                      for (const entry of Set.prototype.values.call(
                        value
                      ) as SetIterator<unknown>) {
                        const next = sanitizeReturnedErrors(entry, seen)
                        changed ||= next !== entry
                        clone.add(next)
                      }
                      if (!changed) seen.set(value, value)
                      return changed ? clone : value
                    }
                    if (
                      !Array.isArray(value) &&
                      Object.getPrototypeOf(value) !== Object.prototype &&
                      Object.getPrototypeOf(value) !== null
                    )
                      return value
                    const clone: object = Array.isArray(value)
                      ? []
                      : Object.create(Object.getPrototypeOf(value))
                    seen.set(value, clone)
                    let changed = false
                    for (const key of Reflect.ownKeys(value)) {
                      const descriptor = Object.getOwnPropertyDescriptor(value, key)
                      if (!descriptor || !('value' in descriptor)) continue
                      const next = sanitizeReturnedErrors(descriptor.value, seen)
                      changed ||= next !== descriptor.value
                      entries.push([key, next])
                    }
                    if (!changed) {
                      seen.set(value, value)
                      return value
                    }
                    for (const [key, next] of entries)
                      Object.defineProperty(clone, key, {
                        value: next,
                        enumerable: true,
                        configurable: true,
                        writable: true,
                      })
                    return clone
                  }
                  const safeResult = sanitizeReturnedErrors(result)
                  const value = await encodeArgument(safeResult, {
                    label: 'callback result',
                  })
                  reply({ ok: true, value })
                } finally {
                  inFlightCallbacks -= 1
                }
              } catch (error) {
                reply({
                  ok: false,
                  error: {
                    name: isError(error) ? error.name : 'Error',
                    message: isError(error) ? error.message : String(error),
                  },
                })
              }
            })()
          },
          onEvent: (channel, payload) => {
            void (async () => {
              const decoded = await decodeArgument(
                payload,
                undefined,
                `event ${channel}`,
                resolved.decodeLimits
              )
              for (const fn of eventListeners.get(channel) ?? []) fn(decoded)
            })().catch((error) => emitReport('event:error', { error }))
          },
          onEnvelope: (dir, envelope) => {
            if (!hasIsolationHook(resolved, dir === 'out' ? 'wire:out' : 'wire:in')) return
            emitReport(dir === 'out' ? 'wire:out' : 'wire:in', {
              kind: envelope.t,
            })
          },
        },
        {
          handlers: resolved.hostcallHandlers,
          quotas: resolved.hostcallQuotas,
          maxHostcallBytes: resolved.maxHostcallBytes,
        }
      )
      await new Promise<void>((resolve, reject) => {
        let settled = false
        const timer = setTimeout(() => {
          if (settled) return
          settled = true
          reject(new E_ISOLATION_READY_TIMEOUT([readyTimeoutMs]))
        }, readyTimeoutMs)
        const poll = (): void => {
          if (settled) return
          if (endpoint?.isReady) {
            settled = true
            clearTimeout(timer)
            resolve()
            return
          }
          // A guest that crashes BEFORE its `ready` envelope (bogus worker URL, top-level throw in the
          // guest module, immediate child exit) must fail the connection immediately as a crash — not
          // sit out the full ready timeout only to misreport it as E_ISOLATION_READY_TIMEOUT.
          if (state === 'crashed') {
            settled = true
            clearTimeout(timer)
            reject(new E_ISOLATED_CRASHED([spec.name]))
            return
          }
          setTimeout(poll, 0)
        }
        poll()
      })
      emitReport('spawn:ready', { bootMs: Date.now() - startedAt })
    })().catch((err) => {
      state = 'crashed'
      emitReport('spawn:error', { error: err })
      throw err
    })
    return connectPromise
  }

  unsubscribeCrash = transport.onCrash((info) => {
    handleCrash(info)
  })

  const handleCrash = (info: CrashInfo): void => {
    if (state === 'disposed') return
    const inFlight = (endpoint?.pendingCallCount ?? 0) + (endpoint?.openStreamCount ?? 0)
    releaseAllCallbacks()
    endpoint?.terminate(`Isolated service "${spec.name}" crashed: ${info.reason}`)
    for (const cancel of inFlightStreamCancels) cancel()
    inFlightStreamCancels.clear()
    state = 'crashed'
    emitReport('crash', {
      reason: info.reason,
      code: info.code,
      signal: info.signal,
      inFlight,
    })
    for (const fn of crashListeners) {
      try {
        fn(info)
      } catch {
        // A throwing crash subscriber must never break the fan-out to the remaining subscribers.
      }
    }
    if (resolved.autoRespawn) {
      const verdict = resolved.autoRespawn.policy.record()
      emitReport('respawn:auto', { verdict })
      if (verdict === 'respawn') {
        void recycle()
      }
    }
  }

  const ensureReadyOrThrow = (): HostEndpoint => {
    if (state === 'disposed') throw new E_ISOLATED_TERMINATED([spec.name])
    if (state === 'crashed') throw new E_ISOLATED_CRASHED([spec.name])
    if (!endpoint) throw new E_ISOLATED_TERMINATED([spec.name])
    return endpoint
  }

  const callMethod = async (methodName: string, args: unknown[]): Promise<unknown> => {
    await connectPromise
    const ep = ensureReadyOrThrow()
    const descriptor = spec.methods[methodName]
    const mode = codecModeFor(descriptor?.codec)
    // The facade accepts an optional trailing AbortSignal uniformly, regardless of whether the method
    // declared `{ signal: true }` (see `IsolatedFacade` in types.ts). Since descriptors are phantom-typed
    // (no runtime-recoverable argument arity), detect the trailing signal by instance check rather than
    // by position — a signal handed to a method that didn't opt in is simply not forwarded to the guest.
    const trailing = args[args.length - 1]
    const hasTrailingSignal =
      args.length > 0 &&
      typeof AbortSignal !== 'undefined' &&
      isInstanceOf(trailing, 'AbortSignal', AbortSignal)
    const signal = hasTrailingSignal && descriptor?.signal ? (trailing as AbortSignal) : undefined
    const callArgs = hasTrailingSignal ? args.slice(0, -1) : args
    const callId = nextCorrelationId()
    const table = new Map<string, (...args: unknown[]) => unknown>()
    const wireArgs = await Promise.all(
      callArgs.map((a, i) =>
        encodeArgument(a, {
          mode,
          label: `${methodName} args[${i}]`,
          registerCallback: (fn) => {
            if (table.size >= (resolved.maxCallbacksPerCall ?? 100))
              throw new Error('Isolation callback count limit exceeded')
            const cbId = nextCorrelationId()
            table.set(cbId, fn)
            return cbId
          },
          onEscalate: (path, reason) =>
            emitReport('codec:escalate', {
              argPath: `${methodName} args[${i}]${path.length ? `.${path.map(String).join('.')}` : ''}`,
              escalateReason: reason,
            }),
        })
      )
    )
    const start = Date.now()
    emitReport('call:start', { method: methodName })
    callbacks.set(callId, table)
    let id = callId
    try {
      const syncCallback =
        resolved.callbacks === 'sync'
          ? {
              buffer: new SharedArrayBuffer(8 + (resolved.syncCallbackMaxBytes ?? 1_048_576)),
              timeoutMs: resolved.syncCallbackTimeoutMs ?? 30_000,
            }
          : undefined
      if (syncCallback) syncBuffers.set(callId, syncCallback.buffer)
      const call = ep.call(methodName, wireArgs, callId, syncCallback)
      id = call.id
      const promise = call.promise
      if (signal) {
        const onAbort = (): void => {
          releaseCallbacks(callId)
          ep.abort(id)
          emitReport('abort:sent', { method: methodName, id })
        }
        if (signal.aborted) onAbort()
        else signal.addEventListener('abort', onAbort, { once: true })
      }
      const wireResult = await promise
      const result = await decodeArgument(
        wireResult,
        mode,
        `${methodName} result`,
        resolved.decodeLimits
      )
      emitReport('call:settle', {
        method: methodName,
        id,
        durationMs: Date.now() - start,
        ok: true,
      })
      return result
    } catch (err) {
      emitReport('call:settle', {
        method: methodName,
        id,
        durationMs: Date.now() - start,
        ok: false,
        errorMessage: isError(err) ? err.message : String(err),
      })
      throw err
    } finally {
      releaseCallbacks(callId)
    }
  }

  const startStream = (streamName: string, args: unknown[]): ReadableStream<unknown> => {
    const descriptor = spec.streams[streamName]
    const mode = codecModeFor(descriptor?.codec)
    let deltaCount = 0
    let firstDeltaMs: number | undefined
    const startedAt = Date.now()
    let cancelFn: (() => void) | undefined
    let cancelled = false
    const streamId = nextCorrelationId()
    const table = new Map<string, (...args: unknown[]) => unknown>()
    // Deltas decode asynchronously, but `stream:end`/`stream:error` arrive synchronously behind
    // them — so a naive `controller.close()` runs while the final delta is still awaiting its
    // decode, and that enqueue is lost to an already-closed controller. Chain every sink callback
    // onto one promise so the terminal signal cannot overtake a delta that preceded it on the wire.
    let pumped: Promise<void> = Promise.resolve()
    // A terminal transition is final: a decode error, a cancellation, or a second terminal wire
    // event can all queue behind one, and touching the controller afterwards throws
    // ERR_INVALID_STATE — which, at the tail of the chain, surfaces as an unhandled rejection.
    let terminated = false
    const sequence = (step: () => Promise<void> | void): void => {
      pumped = pumped.then(async () => {
        if (!terminated) await step()
      }, undefined)
    }
    return new ReadableStream<unknown>({
      start: (controller) => {
        // Terminal-ness belongs to the controller OPERATION, not to the call site that queued it:
        // a delta whose decode fails errors the controller from inside `push`, which is every bit
        // as terminal as a `stream:end`. Latching at the call site missed that path and let a
        // queued end close an already-errored controller.
        const closeStream = (): void => {
          if (terminated) return
          terminated = true
          releaseCallbacks(streamId)
          controller.close()
        }
        const errorStream = (err: unknown): void => {
          if (terminated) return
          terminated = true
          releaseCallbacks(streamId)
          controller.error(err)
        }
        void (async () => {
          try {
            await connectPromise
            const ep = ensureReadyOrThrow()
            const wireArgs = await Promise.all(
              args.map((a, i) =>
                encodeArgument(a, {
                  mode,
                  label: `${streamName} args[${i}]`,
                  registerCallback: (fn) => {
                    if (table.size >= (resolved.maxCallbacksPerCall ?? 100))
                      throw new Error('Isolation callback count limit exceeded')
                    const cbId = nextCorrelationId()
                    table.set(cbId, fn)
                    return cbId
                  },
                  onEscalate: (path, reason) =>
                    emitReport('codec:escalate', {
                      argPath: `${streamName} args[${i}]${path.length ? `.${path.map(String).join('.')}` : ''}`,
                      escalateReason: reason,
                    }),
                })
              )
            )
            if (cancelled) return
            callbacks.set(streamId, table)
            emitReport('stream:start', { streamName })
            let id: string
            try {
              id = ep.startStream(
                streamName,
                wireArgs,
                {
                  push: (delta) => {
                    deltaCount += 1
                    if (firstDeltaMs === undefined) firstDeltaMs = Date.now() - startedAt
                    sequence(async () => {
                      try {
                        const decoded = await decodeArgument(
                          delta,
                          mode,
                          `${streamName} delta`,
                          resolved.decodeLimits
                        )
                        controller.enqueue(decoded)
                      } catch (err) {
                        errorStream(err)
                      }
                    })
                  },
                  end: () => {
                    releaseCallbacks(streamId)
                    sequence(() => {
                      inFlightStreamCancels.delete(cancelFn!)
                      emitReport('stream:end', {
                        streamName,
                        deltaCount,
                        firstDeltaMs,
                      })
                      closeStream()
                    })
                  },
                  error: (wireError) => {
                    releaseCallbacks(streamId)
                    sequence(async () => {
                      inFlightStreamCancels.delete(cancelFn!)
                      const err = await fromWireError(wireError, resolved.decodeLimits)
                      emitReport('stream:error', {
                        streamName,
                        streamError: err,
                      })
                      errorStream(err)
                    })
                  },
                },
                streamId
              )
            } catch (error) {
              releaseCallbacks(streamId)
              throw error
            }
            cancelFn = () => {
              releaseCallbacks(streamId)
              ep.cancelStream(id)
            }
            inFlightStreamCancels.add(cancelFn)
          } catch (err) {
            // Setup failure (encode, connect, ready timeout) is terminal too, and can land after a
            // sink callback has already queued — so it goes through the same latch.
            errorStream(err)
          }
        })()
      },
      cancel: () => {
        cancelled = true
        releaseCallbacks(streamId)
        if (cancelFn) {
          inFlightStreamCancels.delete(cancelFn)
          cancelFn()
          emitReport('stream:cancel', { streamName, deltaCount, firstDeltaMs })
        }
      },
    })
  }

  const api = {} as Record<string, (...a: unknown[]) => unknown>
  for (const methodName of Object.keys(spec.methods)) {
    api[methodName] = (...args: unknown[]) => callMethod(methodName, args)
  }
  for (const streamName of Object.keys(spec.streams)) {
    api[streamName] = (...args: unknown[]) => startStream(streamName, args)
  }

  const dispose = async (): Promise<void> => {
    if (state === 'disposed') return
    emitReport('dispose:start')
    const ep = endpoint
    releaseAllCallbacks()
    // Ask nicely first (when there's a live, ready endpoint), then give the guest `disposeGraceMs` to
    // exit on its own before forcing `transport.terminate()` unconditionally. Nothing at this layer
    // reports "the guest process/worker actually exited" short of the transport's crash callback (which
    // is reserved for UNEXPECTED exits) — so a graceful shutdown always ends in `transport.terminate()`
    // being called, and `forced` reflects whether shutdown was even attempted vs. skipped outright.
    const attemptedGraceful = Boolean(ep && state === 'ready')
    if (attemptedGraceful) {
      ep!.shutdown()
      await new Promise<void>((resolve) => setTimeout(resolve, disposeGraceMs))
    }
    state = 'disposed'
    unsubscribeCrash?.()
    ep?.terminate(new E_ISOLATED_TERMINATED([spec.name]).message)
    for (const cancel of inFlightStreamCancels) cancel()
    inFlightStreamCancels.clear()
    disposed = true
    await transport.terminate()
    emitReport('dispose:done', { forced: !attemptedGraceful })
  }

  const recycle = async (): Promise<void> => {
    if (disposed) return
    emitReport('recycle:start')
    releaseAllCallbacks()
    endpoint?.terminate(new E_ISOLATED_TERMINATED([spec.name]).message)
    for (const cancel of inFlightStreamCancels) cancel()
    inFlightStreamCancels.clear()
    await transport.terminate()
    await connect()
    emitReport('recycle:done')
  }

  connect()

  return {
    api: api as IsolatedFacade<S>,
    on: <K extends keyof S['events'] & string>(
      channel: K,
      fn: IsolatedEventListener<S, K>
    ): (() => void) => {
      let set = eventListeners.get(channel)
      if (!set) {
        set = new Set()
        eventListeners.set(channel, set)
      }
      const wrapped = fn as (payload: unknown) => void
      set.add(wrapped)
      return () => set!.delete(wrapped)
    },
    onCrash: (fn) => {
      crashListeners.add(fn)
      return () => crashListeners.delete(fn)
    },
    get state() {
      return state
    },
    dispose,
    recycle,
  }
}
