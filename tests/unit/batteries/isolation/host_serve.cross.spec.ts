import { Media } from '@nhtio/adk'
import { encode } from '@nhtio/encoder'
import { describe, expect, it, vi } from 'vitest'
import { registerAdkEncodables } from '@nhtio/adk/batteries/encoding'
import { inMemoryMediaReader, fromFetch, registerMediaReaderResolver } from '@nhtio/adk/common'
import {
  createCrashPolicy,
  createIsolatedService,
  defineIsolatedService,
  E_ISOLATION_READY_TIMEOUT,
  event,
  GuestEndpoint,
  method,
  serveIsolatedOverPort,
  stream,
  type CrashInfo,
  type IsolatedEmitter,
  type IsolatedImplementationFactory,
  type IsolatedServiceSpec,
  type IsolationCallContext,
  type IsolationReport,
  type IsolationTransport,
  type PortLike,
  type ServeIsolatedOptions,
  type StreamHandle,
} from '@nhtio/adk/batteries/isolation'

/**
 * Full end-to-end integration specs: `createIsolatedService` (host.ts) driving
 * `serveIsolatedOverPort` (serve.ts) through the complete wire-protocol + tiered-codec stack, over
 * linked in-memory fake `PortLike` pairs — never a real Worker/child_process (that's WP2/WP3). Where
 * `protocol.cross.spec.ts` exercises `HostEndpoint`/`GuestEndpoint` directly, these specs exercise the
 * full public API surface a real caller uses.
 */

/** A linked pair of in-memory fake `PortLike`s — everything `A.post()`s arrives (async, next
 *  microtask) at every listener registered via `B.onMessage()`, and vice versa. Same fixture used in
 *  protocol.cross.spec.ts. */
const createLinkedPorts = (): [PortLike, PortLike] => {
  const listenersA = new Set<(msg: unknown) => void>()
  const listenersB = new Set<(msg: unknown) => void>()
  const portA: PortLike = {
    post: (msg) => {
      queueMicrotask(() => {
        for (const fn of listenersB) fn(msg)
      })
    },
    onMessage: (fn) => {
      listenersA.add(fn)
      return () => listenersA.delete(fn)
    },
  }
  const portB: PortLike = {
    post: (msg) => {
      queueMicrotask(() => {
        for (const fn of listenersA) fn(msg)
      })
    },
    onMessage: (fn) => {
      listenersB.add(fn)
      return () => listenersB.delete(fn)
    },
  }
  return [portA, portB]
}

/** Real (not microtask-counted) delay — several layers here involve a lazy dynamic `import('@nhtio/
 *  encoder')` the first time any argument is encoded, so a fixed microtask-tick count is fragile;
 *  a short real timer reliably flushes everything in flight. */
const wait = (ms = 25): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** A host-side `IsolationTransport` whose `connect()` spawns a FRESH linked port pair and serves
 *  `spec`/`factory` over the guest side of it via `serveIsolatedOverPort` — simulating a real
 *  Worker/child_process spawn closely enough for WP1's protocol-substrate-level integration tests.
 *  `recycle()`/manual `dispose()` naturally exercise this transport's `terminate()` + a fresh
 *  `connect()`. `crash()` lets a test simulate `IsolationTransport.onCrash` firing. */
interface TestTransport extends IsolationTransport {
  crash: (info: CrashInfo) => void
  connectCount: () => number
  terminateCount: () => number
}

const createLinkedTransport = <S extends IsolatedServiceSpec>(
  spec: S,
  factory: IsolatedImplementationFactory<S>,
  serveOptions?: ServeIsolatedOptions
): TestTransport => {
  let connectCount = 0
  let terminateCount = 0
  const crashHandlers = new Set<(info: CrashInfo) => void>()
  let currentStop: (() => void) | undefined

  const connect = async (): Promise<PortLike> => {
    connectCount += 1
    const [hostPort, guestPort] = createLinkedPorts()
    const { stop } = serveIsolatedOverPort(spec, factory, guestPort, serveOptions)
    currentStop = stop
    return hostPort
  }
  const terminate = async (): Promise<void> => {
    terminateCount += 1
    currentStop?.()
  }
  const onCrash = (fn: (info: CrashInfo) => void): (() => void) => {
    crashHandlers.add(fn)
    return () => crashHandlers.delete(fn)
  }

  return {
    connect,
    terminate,
    onCrash,
    crash: (info) => {
      for (const fn of crashHandlers) fn(info)
    },
    connectCount: () => connectCount,
    terminateCount: () => terminateCount,
  }
}

/** A transport whose guest never signals `ready` — for exercising `E_ISOLATION_READY_TIMEOUT`. */
const createNeverReadyTransport = (): IsolationTransport => ({
  connect: async () => ({
    post: () => {},
    onMessage: () => () => {},
  }),
  terminate: async () => {},
  onCrash: () => () => {},
})

describe('host callback dispatch', () => {
  it('registers handles, dispatches invocations and releases them after settlement', async () => {
    const spec = defineIsolatedService({
      name: 'callbacks',
      methods: { run: method<[unknown], unknown>() },
    })
    let guest!: GuestEndpoint
    let callId = ''
    let cbId = ''
    let result: Promise<unknown> | undefined
    const transport: IsolationTransport = {
      connect: async () => {
        const [host, port] = createLinkedPorts()
        guest = new GuestEndpoint(port, {
          onCall: (id, _method, args) => {
            callId = id
            cbId = args[0].callbacks![0].cbId
            result = guest.callback(id, cbId, [{ enc: 'raw', v: 4 }])
          },
        })
        queueMicrotask(() => guest.ready(false))
        return host
      },
      terminate: async () => guest.terminate(),
      onCrash: () => () => {},
    }
    const service = createIsolatedService(spec, transport, { disposeGraceMs: 1 })
    const call = service.api.run({ nested: (n: number) => n + 1 })
    while (!result) await wait(5)
    await expect(result).resolves.toEqual({ enc: 'raw', v: 5 })
    guest.settleOk(callId, { enc: 'raw', v: 'done' })
    await expect(call).resolves.toBe('done')
    await expect(guest.callback(callId, cbId, [])).rejects.toThrow('released')
    await service.dispose()
  })

  it('rejects cross-call handles and settles pending invocations on release', async () => {
    const spec = defineIsolatedService({
      name: 'ownership',
      methods: { run: method<[unknown], unknown>() },
    })
    let guest!: GuestEndpoint
    const calls: Array<{ id: string; cbId: string }> = []
    const transport: IsolationTransport = {
      connect: async () => {
        const [host, port] = createLinkedPorts()
        guest = new GuestEndpoint(port, {
          onCall: (id, _method, args) => {
            calls.push({ id, cbId: args[0].callbacks![0].cbId })
          },
        })
        queueMicrotask(() => guest.ready(false))
        return host
      },
      terminate: async () => guest.terminate(),
      onCrash: () => () => {},
    }
    const service = createIsolatedService(spec, transport, { disposeGraceMs: 1 })
    const first = service.api.run(() => new Promise(() => {}))
    const second = service.api.run(() => 2)
    while (calls.length < 2) await wait(5)
    await expect(guest.callback(calls[1].id, calls[0].cbId, [])).rejects.toThrow('released')
    const pending = guest.callback(calls[0].id, calls[0].cbId, [])
    const rejected = expect(pending).rejects.toThrow('released')
    await wait(5)
    guest.settleOk(calls[0].id, { enc: 'raw', v: 1 })
    await expect(first).resolves.toBe(1)
    await rejected
    guest.settleOk(calls[1].id, { enc: 'raw', v: 2 })
    await second
    await service.dispose()
  })

  it('releases handles when posting a call fails synchronously', async () => {
    const spec = defineIsolatedService({
      name: 'send-failure',
      methods: { run: method<[unknown], unknown>() },
    })
    let guest!: GuestEndpoint
    let captured: { id: string; cbId: string } | undefined
    const transport: IsolationTransport = {
      connect: async () => {
        const [host, port] = createLinkedPorts()
        guest = new GuestEndpoint(port, {})
        queueMicrotask(() => guest.ready(false))
        return {
          ...host,
          post: (message) => {
            const envelope = message as {
              t: string
              id: string
              args: Array<{ callbacks: Array<{ cbId: string }> }>
            }
            if (envelope.t === 'call') {
              captured = { id: envelope.id, cbId: envelope.args[0].callbacks[0].cbId }
              throw new Error('post failed')
            }
            host.post(message)
          },
        }
      },
      terminate: async () => guest.terminate(),
      onCrash: () => () => {},
    }
    const service = createIsolatedService(spec, transport, { disposeGraceMs: 1 })
    await expect(service.api.run(() => 1)).rejects.toThrow('post failed')
    await expect(guest.callback(captured!.id, captured!.cbId, [])).rejects.toThrow('released')
    await service.dispose()
  })

  it('preserves unchanged callback return containers and sanitizes nested map errors', async () => {
    const spec = defineIsolatedService({
      name: 'callback-containers',
      methods: { run: method<[() => unknown], unknown>() },
    })
    const transport = createLinkedTransport(spec, () => ({
      run: async (callback) => await (callback as () => unknown)(),
    }))
    const service = createIsolatedService(spec, transport, { disposeGraceMs: 1 })
    const date = new Date(0)
    const bytes = new Uint8Array([1, 2])
    const returned = new Map([[date, new Set([bytes])]])
    await expect(service.api.run(() => returned)).resolves.toEqual(returned)
    const error = new TypeError('private')
    error.stack = 'private stack'
    const result = (await service.api.run(() => new Map([['error', error]]))) as Map<
      string,
      unknown
    >
    expect(result.get('error')).toEqual({ name: 'TypeError', message: 'private' })
    await service.dispose()
  })

  it('sanitizes errors returned by host callbacks', async () => {
    const spec = defineIsolatedService({
      name: 'callback-error-value',
      methods: { run: method<[() => unknown], unknown>() },
    })
    const transport = createLinkedTransport(spec, () => ({
      run: async (callback) => {
        const value = (await (callback as () => unknown)()) as { nested: Error }
        return { name: value.nested.name, message: value.nested.message, stack: value.nested.stack }
      },
    }))
    const service = createIsolatedService(spec, transport, { disposeGraceMs: 1 })
    const error = new Error('returned')
    error.name = 'SpecificError'
    error.stack = 'host private stack'
    const result = (await service.api.run(() => ({ nested: error }))) as {
      name: string
      message: string
      stack?: string
    }
    expect(result.name).toBe('SpecificError')
    expect(result.message).toBe('returned')
    expect(result.stack).toBeUndefined()
    await service.dispose()
  })

  it('reports malformed event payloads without unhandled rejections', async () => {
    const spec = defineIsolatedService({
      name: 'bad-event',
      methods: { run: method<[], unknown>() },
    })
    let guest!: GuestEndpoint
    const transport: IsolationTransport = {
      connect: async () => {
        const [host, port] = createLinkedPorts()
        guest = new GuestEndpoint(port, {})
        queueMicrotask(() => {
          guest.ready(false)
          port.post({ t: 'event', channel: 'test', payload: { enc: 'raw', v: {}, paths: null } })
        })
        return host
      },
      terminate: async () => guest.terminate(),
      onCrash: () => () => {},
    }
    const reports: IsolationReport[] = []
    const service = createIsolatedService(spec, transport, {
      disposeGraceMs: 1,
      onEventError: (report) => reports.push(report),
    })
    await wait(30)
    expect(reports).toHaveLength(1)
    expect(String(reports[0].error)).toContain('Malformed isolation paths')
    await service.dispose()
  })

  it('keeps stream callbacks until end and rejects retained handles afterwards', async () => {
    const spec = defineIsolatedService({
      name: 'stream-callback',
      methods: { invoke: method<[], unknown>() },
      streams: { values: stream<[unknown], number>() },
    })
    let saved!: (n: number) => Promise<number>
    const transport = createLinkedTransport(spec, () => ({
      invoke: () => saved(1),
      values: async function* (cb: unknown) {
        saved = cb as (n: number) => Promise<number>
        yield await saved(3)
      },
    }))
    const service = createIsolatedService(spec, transport, { disposeGraceMs: 1 })
    const reader = service.api.values((n: number) => n * 2).getReader()
    expect(await reader.read()).toEqual({ done: false, value: 6 })
    const end = await reader.read()
    expect(end.done).toBe(true)
    await expect(service.api.invoke()).rejects.toThrow('callback has been released')
    await service.dispose()
  })

  it('releases stream callbacks on cancellation', async () => {
    const spec = defineIsolatedService({
      name: 'cancel-callback',
      methods: { invoke: method<[], unknown>() },
      streams: { values: stream<[unknown], number>() },
    })
    let saved!: () => Promise<number>
    const transport = createLinkedTransport(spec, () => ({
      invoke: () => saved(),
      values: async function* (cb: unknown) {
        saved = cb as () => Promise<number>
        yield await saved()
        yield 2
      },
    }))
    const service = createIsolatedService(spec, transport, { disposeGraceMs: 1 })
    const reader = service.api.values(() => 1).getReader()
    const first = await reader.read()
    expect(first.value).toBe(1)
    await reader.cancel()
    await wait()
    await expect(service.api.invoke()).rejects.toThrow('callback has been released')
    await service.dispose()
  })

  it('rejects a guest callback retained after its call settles', async () => {
    const spec = defineIsolatedService({
      name: 'late',
      methods: { store: method<[unknown], void>(), invoke: method<[], unknown>() },
    })
    let saved!: () => Promise<unknown>
    const transport = createLinkedTransport(spec, () => ({
      store: (cb: unknown) => {
        saved = cb as () => Promise<unknown>
      },
      invoke: () => saved(),
    }))
    const service = createIsolatedService(spec, transport, { disposeGraceMs: 1 })
    await service.api.store(() => 42)
    await expect(service.api.invoke()).rejects.toThrow('callback has been released')
    await service.dispose()
  })

  it('rejects concurrent callback invocations beyond the limit', async () => {
    const spec = defineIsolatedService({
      name: 'concurrency',
      methods: { run: method<[unknown], unknown>() },
    })
    let guest!: GuestEndpoint
    let release!: () => void
    const transport: IsolationTransport = {
      connect: async () => {
        const [host, port] = createLinkedPorts()
        guest = new GuestEndpoint(port, {
          onCall: (id, _method, args) => {
            const cbId = args[0].callbacks![0].cbId
            void guest
              .callback(id, cbId, [])
              .then(() => guest.settleOk(id, { enc: 'raw', v: null }))
              .catch(() => {})
            void guest.callback(id, cbId, []).catch((error) => {
              release = () => guest.settleError(id, { name: error.name, message: error.message })
            })
          },
        })
        queueMicrotask(() => guest.ready(false))
        return host
      },
      terminate: async () => guest.terminate(),
      onCrash: () => () => {},
    }
    const service = createIsolatedService(spec, transport, {
      maxInFlightCallbacks: 1,
      disposeGraceMs: 1,
    })
    const pending = service.api.run(() => new Promise(() => {}))
    while (!release) await wait(5)
    release()
    await expect(pending).rejects.toThrow('concurrency limit')
    await service.dispose()
  })

  it('rejects arguments exceeding the callback limit', async () => {
    const spec = defineIsolatedService({
      name: 'limits',
      methods: { run: method<[unknown], unknown>() },
    })
    const transport = createLinkedTransport(spec, () => ({ run: () => null }))
    const service = createIsolatedService(spec, transport, {
      maxCallbacksPerCall: 1,
      disposeGraceMs: 1,
    })
    await expect(service.api.run({ a: () => {}, b: () => {} })).rejects.toThrow(
      'callback count limit'
    )
    await service.dispose()
  })
})

describe('createIsolatedService() + serveIsolatedOverPort() — call/result round-trip', () => {
  it('round-trips a synchronous request/response call through the full stack', async () => {
    const spec = defineIsolatedService({
      name: 'calc',
      methods: { add: method<[number, number], number>() },
    })
    const transport = createLinkedTransport(spec, () => ({ add: (a: number, b: number) => a + b }))
    const service = createIsolatedService(spec, transport, { disposeGraceMs: 10 })
    await expect(service.api.add(2, 3)).resolves.toBe(5)
    await service.dispose()
  })

  it('supports an async guest implementation', async () => {
    const spec = defineIsolatedService({
      name: 'calc-async',
      methods: { addAsync: method<[number, number], number>() },
    })
    const transport = createLinkedTransport(spec, () => ({
      addAsync: async (a: number, b: number) => a + b,
    }))
    const service = createIsolatedService(spec, transport, { disposeGraceMs: 10 })
    await expect(service.api.addAsync(4, 5)).resolves.toBe(9)
    await service.dispose()
  })
})

describe('wire data and decode limits', () => {
  it('preserves marker-shaped arguments and results without resolving media readers', async () => {
    registerAdkEncodables()
    const readerResolver = vi.fn(() => fromFetch('https://example.invalid/media'))
    registerMediaReaderResolver('media:test-wire', readerResolver)
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const media = Media.toolGenerated({
      kind: 'image',
      mimeType: 'image/png',
      filename: 'x.png',
      reader: {
        ...fromFetch('https://example.invalid/media'),
        describe: () => ({ tag: 'media:test-wire', locator: {} }),
      },
    })
    const payload = {
      nested: { __nhtio$: encode(media as never) },
      media: {
        kind: 'image',
        reader: { tag: 'media:test-wire', locator: { url: 'https://example.invalid/media' } },
      },
    }
    const spec = defineIsolatedService({
      name: 'plain-data',
      methods: { echo: method<[typeof payload], typeof payload>() },
    })
    let received: typeof payload | undefined
    const transport = createLinkedTransport(spec, () => ({
      echo: (value: typeof payload) => {
        received = value
        return value
      },
    }))
    const service = createIsolatedService(spec, transport, { disposeGraceMs: 10 })
    try {
      const result = await service.api.echo(payload)
      expect(received).toEqual(payload)
      expect(result).toEqual(payload)
      expect(result.media).not.toBeInstanceOf(Media)
      expect(readerResolver).not.toHaveBeenCalled()
      expect(fetchSpy).not.toHaveBeenCalled()
    } finally {
      await service.dispose()
      fetchSpy.mockRestore()
    }
  })

  it('applies host service decode limits while the default accepts 8 MiB media', async () => {
    registerAdkEncodables()
    const media = Media.toolGenerated({
      kind: 'image',
      mimeType: 'image/png',
      filename: 'x.png',
      reader: inMemoryMediaReader(new Uint8Array(8 * 1024 * 1024)),
    })
    const spec = defineIsolatedService({
      name: 'media-limit',
      methods: { get: method<[], Media>() },
    })
    const makeTransport = () => createLinkedTransport(spec, () => ({ get: () => media }))
    const limited = createIsolatedService(spec, makeTransport(), {
      disposeGraceMs: 10,
      decodeLimits: { maxInflatedBytes: 1024 },
    })
    const normal = createIsolatedService(spec, makeTransport(), { disposeGraceMs: 10 })
    try {
      await expect(limited.api.get()).rejects.toThrow('encod')
      const restored = await normal.api.get()
      expect(restored).toBeInstanceOf(Media)
      const bytes = await restored.asBytes()
      expect(bytes.length).toBe(8 * 1024 * 1024)
    } finally {
      await Promise.all([limited.dispose(), normal.dispose()])
    }
  }, 30000)
})

describe('error crossing', () => {
  it('crosses a synchronously thrown Error back as a rejected promise, message preserved', async () => {
    const spec = defineIsolatedService({ name: 'fails', methods: { boom: method<[], void>() } })
    const transport = createLinkedTransport(spec, () => ({
      boom: () => {
        throw new Error('kaboom')
      },
    }))
    const service = createIsolatedService(spec, transport, { disposeGraceMs: 10 })
    await expect(service.api.boom()).rejects.toThrow('kaboom')
    await service.dispose()
  })

  it('crosses a rejected promise the same way as a synchronous throw', async () => {
    const spec = defineIsolatedService({
      name: 'fails-async',
      methods: { boomAsync: method<[], void>() },
    })
    const transport = createLinkedTransport(spec, () => ({
      boomAsync: async () => {
        throw new Error('async kaboom')
      },
    }))
    const service = createIsolatedService(spec, transport, { disposeGraceMs: 10 })
    await expect(service.api.boomAsync()).rejects.toThrow('async kaboom')
    await service.dispose()
  })

  it('crosses a bare Error passed as a method ARGUMENT (auto-tier exotic escalation)', async () => {
    const spec = defineIsolatedService({
      name: 'error-arg-svc',
      methods: { describeError: method<[Error], string>() },
    })
    const transport = createLinkedTransport(spec, () => ({
      describeError: (err: Error) => `${err.name}: ${err.message}`,
    }))
    const service = createIsolatedService(spec, transport, { disposeGraceMs: 10 })
    const result = await service.api.describeError(new TypeError('bad'))
    // Per codec.cross.spec.ts's confirmed finding: the real @nhtio/encoder's default (non-registered)
    // Error round-trip loses subclass/name fidelity — the guest sees a generic Error named 'Error', not
    // 'TypeError'. Documenting that consequence at the full integration level too.
    expect(result).toBe('Error: bad')
    await service.dispose()
  })
})

describe('events', () => {
  it('fans out an emitted event to a subscribed host-side listener, and stops after unsubscribe', async () => {
    const spec = defineIsolatedService({ name: 'ticker', events: { tick: event<number>() } })
    let capturedEmit: IsolatedEmitter<typeof spec> | undefined
    const transport = createLinkedTransport(spec, ({ emit }) => {
      capturedEmit = emit
      return {}
    })
    const service = createIsolatedService(spec, transport, { disposeGraceMs: 10 })
    const received: number[] = []
    const unsubscribe = service.on('tick', (n) => received.push(n))
    capturedEmit!.tick(7)
    await wait()
    expect(received).toEqual([7])
    unsubscribe()
    capturedEmit!.tick(8)
    await wait()
    expect(received).toEqual([7]) // unsubscribed — no further delivery
    await service.dispose()
  })
})

describe('streams', () => {
  it('fans out deltas in order and closes the ReadableStream on end', async () => {
    const spec = defineIsolatedService({
      name: 'ticks-svc',
      streams: { ticks: stream<[number], number>() },
    })
    const transport = createLinkedTransport(spec, () => ({
      ticks: async function* (count: number) {
        for (let i = 0; i < count; i++) yield i
      },
    }))
    const service = createIsolatedService(spec, transport, { disposeGraceMs: 10 })
    const reader = service.api.ticks(3).getReader()
    const deltas: number[] = []
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      deltas.push(value)
    }
    expect(deltas).toEqual([0, 1, 2])
    await service.dispose()
  })

  it('a synchronous throw inside the guest stream factory surfaces as a stream error', async () => {
    const spec = defineIsolatedService({
      name: 'boom-stream-svc',
      streams: { boomStream: stream<[], void>() },
    })
    const transport = createLinkedTransport(spec, () => ({
      boomStream: () => {
        throw new Error('stream setup exploded')
      },
    }))
    const service = createIsolatedService(spec, transport, { disposeGraceMs: 10 })
    const reader = service.api.boomStream().getReader()
    await expect(reader.read()).rejects.toThrow('stream setup exploded')
    await service.dispose()
  })

  it('a delta whose DECODE fails errors the stream once, and a later end cannot close it', async () => {
    // A decode failure errors the controller from inside `push` — every bit as terminal as a
    // `stream:end`, but reached from a different call site. Latching terminal-ness at the CALL SITE
    // rather than at the controller operation let the queued end run afterwards and call close() on
    // an already-errored controller, which throws ERR_INVALID_STATE at the tail of the promise
    // chain and surfaces as an unhandled rejection.
    // Cross-runtime: Node reports an unhandled rejection on `process`, the browser fires an
    // `unhandledrejection` event on `window`. The BEHAVIOUR under test is identical in both, so
    // this spec stays `.cross.` and adapts the listener rather than going node-only.
    const rejections: unknown[] = []
    const isNode = typeof process !== 'undefined' && typeof process.on === 'function'
    const onNodeRejection = (err: unknown): void => void rejections.push(err)
    const onWebRejection = (rejection: PromiseRejectionEvent): void =>
      void rejections.push(rejection.reason)
    if (isNode) process.on('unhandledRejection', onNodeRejection)
    else globalThis.addEventListener('unhandledrejection', onWebRejection)
    try {
      const spec = defineIsolatedService({
        name: 'bad-decode-svc',
        streams: {
          // The guest encodes normally; the HOST's decode is what throws, so the failure lands in
          // `push` with a well-formed `stream:end` already queued behind it.
          poison: stream<[], number>({
            codec: {
              encode: (v: unknown) => JSON.stringify(v),
              decode: () => {
                throw new Error('decode exploded')
              },
            },
          }),
        },
      })
      const transport = createLinkedTransport(spec, () => ({
        poison: async function* () {
          yield 1
        },
      }))
      const service = createIsolatedService(spec, transport, { disposeGraceMs: 10 })
      const reader = service.api.poison().getReader()
      await expect(reader.read()).rejects.toThrow('decode exploded')
      // Let the queued `stream:end` run against the already-errored controller.
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(rejections).toEqual([])
      await service.dispose()
    } finally {
      if (isNode) process.off('unhandledRejection', onNodeRejection)
      else globalThis.removeEventListener('unhandledrejection', onWebRejection)
    }
  })

  it('cancelling the host ReadableStream stops an async-generator guest via iterator.return()', async () => {
    const spec = defineIsolatedService({
      name: 'cancellable-stream-svc',
      streams: { count: stream<[], number>() },
    })
    let ranFinally = false
    const transport = createLinkedTransport(spec, () => ({
      count: async function* (_handle: StreamHandle) {
        try {
          let i = 0
          while (true) {
            yield i
            i += 1
            await wait(5)
          }
        } finally {
          ranFinally = true
        }
      },
    }))
    const service = createIsolatedService(spec, transport, { disposeGraceMs: 10 })
    const reader = service.api.count().getReader()
    await reader.read() // ensure the stream is open and has produced at least one delta
    await reader.cancel('client done')
    await wait(30)
    expect(ranFinally).toBe(true)
    await service.dispose()
  })

  it('cancelling the host ReadableStream aborts the guest StreamHandle.signal for a ReadableStream-returning guest', async () => {
    const spec = defineIsolatedService({
      name: 'rs-stream-svc',
      streams: { count2: stream<[], number>() },
    })
    let capturedSignal: AbortSignal | undefined
    const transport = createLinkedTransport(spec, () => ({
      count2: (handle: StreamHandle) => {
        capturedSignal = handle.signal
        return new ReadableStream<number>({
          start: (controller) => controller.enqueue(1),
        })
      },
    }))
    const service = createIsolatedService(spec, transport, { disposeGraceMs: 10 })
    const reader = service.api.count2().getReader()
    await reader.read()
    await reader.cancel()
    await wait(30)
    expect(capturedSignal?.aborted).toBe(true)
    await service.dispose()
  })
})

describe('method abort (trailing AbortSignal)', () => {
  it('forwards abort to the guest ctx.signal ONLY when the descriptor declared { signal: true }', async () => {
    const spec = defineIsolatedService({
      name: 'abortable',
      methods: { cancellable: method<[], string>({ signal: true }) },
    })
    let capturedSignal: AbortSignal | undefined
    const transport = createLinkedTransport(spec, () => ({
      cancellable: (ctx?: IsolationCallContext) =>
        new Promise<string>((_resolve, reject) => {
          capturedSignal = ctx!.signal
          ctx!.signal.addEventListener('abort', () => reject(new Error('cancelled by host')))
        }),
    }))
    const service = createIsolatedService(spec, transport, { disposeGraceMs: 10 })
    const controller = new AbortController()
    const pending = service.api.cancellable(controller.signal)
    await wait()
    expect(capturedSignal?.aborted).toBe(false)
    controller.abort()
    await expect(pending).rejects.toThrow('cancelled by host')
    await service.dispose()
  })

  it('a trailing signal is accepted on the facade uniformly but NOT forwarded when the descriptor did not opt in', async () => {
    const spec = defineIsolatedService({
      name: 'not-abortable',
      methods: { plain: method<[], string>() },
    })
    let argsSeen: unknown[] = []
    const transport = createLinkedTransport(spec, () => ({
      plain: (...args: unknown[]) => {
        argsSeen = args
        return 'ok'
      },
    }))
    const service = createIsolatedService(spec, transport, { disposeGraceMs: 10 })
    const controller = new AbortController()
    await expect(service.api.plain(controller.signal)).resolves.toBe('ok')
    expect(argsSeen).toEqual([]) // the signal was stripped — never forwarded as a ctx param
    await service.dispose()
  })
})

describe('ready-timeout', () => {
  it('rejects a call with E_ISOLATION_READY_TIMEOUT when the guest never signals ready', async () => {
    const spec = defineIsolatedService({
      name: 'never-ready',
      methods: { ping: method<[], string>() },
    })
    const transport = createNeverReadyTransport()
    const service = createIsolatedService(spec, transport, { readyTimeoutMs: 20 })
    await expect(service.api.ping()).rejects.toThrow(E_ISOLATION_READY_TIMEOUT)
  })
})

describe('dispose()', () => {
  it('graceful dispose (guest already ready) reports forced:false and terminates the transport', async () => {
    const spec = defineIsolatedService({
      name: 'disposable',
      methods: { ping: method<[], string>() },
    })
    const transport = createLinkedTransport(spec, () => ({ ping: () => 'pong' }))
    const reports: IsolationReport[] = []
    const service = createIsolatedService(spec, transport, {
      disposeGraceMs: 10,
      onDispose: (r) => reports.push(r),
    })
    await service.api.ping() // ensures ready
    await service.dispose()
    expect(transport.terminateCount()).toBe(1)
    const done = reports.find((r) => r.phase === 'dispose:done')
    expect(done?.forced).toBe(false)
  })

  it('dispose called before the guest has signaled ready is forced (forced:true)', async () => {
    const spec = defineIsolatedService({
      name: 'disposable-not-ready',
      methods: { ping: method<[], string>() },
    })
    const transport = createLinkedTransport(spec, () => ({ ping: () => 'pong' }))
    const reports: IsolationReport[] = []
    const service = createIsolatedService(spec, transport, { onDispose: (r) => reports.push(r) })
    expect(service.state).toBe('starting') // captured before the guest's ready envelope can arrive
    await service.dispose()
    const done = reports.find((r) => r.phase === 'dispose:done')
    expect(done?.forced).toBe(true)
  })

  it('is idempotent — a second dispose() is a no-op', async () => {
    const spec = defineIsolatedService({
      name: 'disposable-twice',
      methods: { ping: method<[], string>() },
    })
    const transport = createLinkedTransport(spec, () => ({ ping: () => 'pong' }))
    const service = createIsolatedService(spec, transport, { disposeGraceMs: 10 })
    await service.api.ping()
    await service.dispose()
    await expect(service.dispose()).resolves.toBeUndefined()
    expect(transport.terminateCount()).toBe(1) // NOT called a second time
  })
})

describe('recycle()', () => {
  it('rejects in-flight calls as terminated, then a fresh call after recycle succeeds against a NEW guest', async () => {
    const spec = defineIsolatedService({
      name: 'recyclable',
      methods: { hang: method<[], string>(), ping: method<[], string>() },
    })
    const transport = createLinkedTransport(spec, () => ({
      hang: () => new Promise<string>(() => {}), // never resolves on its own
      ping: () => 'pong',
    }))
    const service = createIsolatedService(spec, transport, { disposeGraceMs: 10 })
    await service.api.ping() // ensure ready
    const pending = service.api.hang()
    await wait()
    const recyclePromise = service.recycle()
    await expect(pending).rejects.toThrow('was terminated')
    await recyclePromise
    await expect(service.api.ping()).resolves.toBe('pong')
    expect(transport.connectCount()).toBe(2)
    await service.dispose()
  })

  it('event subscriptions survive recycle — the same listener is fed by the NEW guest instance', async () => {
    const spec = defineIsolatedService({
      name: 'recyclable-events',
      events: { tick: event<number>() },
    })
    const emits: IsolatedEmitter<typeof spec>[] = []
    const transport = createLinkedTransport(spec, ({ emit }) => {
      emits.push(emit)
      return {}
    })
    const service = createIsolatedService(spec, transport, { disposeGraceMs: 10 })
    const received: number[] = []
    service.on('tick', (n) => received.push(n))
    emits[0].tick(1)
    await wait()
    expect(received).toEqual([1])
    await service.recycle()
    expect(emits.length).toBe(2) // a new guest instance was spawned
    emits[1].tick(2)
    await wait()
    expect(received).toEqual([1, 2]) // same subscription, now fed by the new guest
    await service.dispose()
  })
})

describe('crash handling + autoRespawn', () => {
  it('a transport-reported crash rejects in-flight calls, flips state to crashed, and reports an accurate inFlight count', async () => {
    const spec = defineIsolatedService({ name: 'crashy', methods: { hang: method<[], string>() } })
    const transport = createLinkedTransport(spec, () => ({
      hang: () => new Promise<string>(() => {}),
    }))
    const reports: IsolationReport[] = []
    const service = createIsolatedService(spec, transport, {
      onCrashReport: (r) => reports.push(r),
    })
    const pending = service.api.hang()
    await wait()
    const crashInfos: CrashInfo[] = []
    service.onCrash((info) => crashInfos.push(info))
    transport.crash({ reason: 'guest process died', code: 1, signal: null })
    await expect(pending).rejects.toThrow(/crashed/)
    expect(service.state).toBe('crashed')
    expect(crashInfos).toEqual([{ reason: 'guest process died', code: 1, signal: null }])
    const crashReport = reports.find((r) => r.phase === 'crash')
    expect(crashReport?.inFlight).toBe(1)
    await service.dispose()
  })

  it('autoRespawn: a "respawn" verdict triggers an automatic recycle()', async () => {
    const spec = defineIsolatedService({
      name: 'auto-respawn-svc',
      methods: { ping: method<[], string>() },
    })
    const transport = createLinkedTransport(spec, () => ({ ping: () => 'pong' }))
    const policy = createCrashPolicy({ maxCrashes: 5 })
    const service = createIsolatedService(spec, transport, {
      autoRespawn: { policy },
      disposeGraceMs: 10,
    })
    await service.api.ping()
    expect(transport.connectCount()).toBe(1)
    transport.crash({ reason: 'transient blip' })
    await wait(40)
    expect(transport.connectCount()).toBe(2) // recycled automatically
    expect(service.state).toBe('ready')
    await expect(service.api.ping()).resolves.toBe('pong')
    await service.dispose()
  })

  it('autoRespawn: a "giveUp" verdict leaves the service crashed (no automatic recycle)', async () => {
    const spec = defineIsolatedService({
      name: 'give-up-svc',
      methods: { ping: method<[], string>() },
    })
    const transport = createLinkedTransport(spec, () => ({ ping: () => 'pong' }))
    const policy = createCrashPolicy({ maxCrashes: 1 }) // the very first crash already gives up
    const service = createIsolatedService(spec, transport, {
      autoRespawn: { policy },
      disposeGraceMs: 10,
    })
    await service.api.ping()
    transport.crash({ reason: 'fatal' })
    await wait(40)
    expect(transport.connectCount()).toBe(1) // no recycle attempted
    expect(service.state).toBe('crashed')
    await expect(service.api.ping()).rejects.toThrow()
    await service.dispose()
  })
})
