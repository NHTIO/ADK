import { Media } from '@nhtio/adk'
import { Worker } from 'node:worker_threads'
import { inMemoryMediaReader } from '@nhtio/adk/common'
import { echoSpec } from '../../../_fixtures/isolation/echo_spec'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { E_ISOLATED_CRASHED } from '@nhtio/adk/batteries/isolation'
import { registerAdkEncodables } from '@nhtio/adk/batteries/encoding'
import { HostEndpoint } from '../../../../src/batteries/isolation/protocol'
import { syncWorkerSpec } from '../../../_fixtures/isolation/sync_worker_spec'
import { workerHostcallSpec } from '../../../_fixtures/isolation/worker_hostcall_spec'
import { prebundleChild, type PrebundledChild } from '../../../_fixtures/isolation/prebundle_child'
import {
  createWorkerThreadsTransport,
  spawnIsolatedWorker,
  type SpawnIsolatedWorkerOptions,
} from '@nhtio/adk/batteries/isolation/worker_threads'

let guest: PrebundledChild
let hostcallGuest: PrebundledChild
let syncGuest: PrebundledChild
beforeAll(async () => {
  syncGuest = await prebundleChild(
    new URL('../../../_fixtures/isolation/sync_worker.ts', import.meta.url).pathname
  )
  hostcallGuest = await prebundleChild(
    new URL('../../../_fixtures/isolation/worker_hostcall.ts', import.meta.url).pathname
  )
  guest = await prebundleChild(
    new URL('../../../_fixtures/isolation/echo_worker.ts', import.meta.url).pathname
  )
}, 120_000)
afterAll(async () => {
  await syncGuest?.dispose()
  await guest?.dispose()
  await hostcallGuest?.dispose()
})

it('round trips a call over a worker thread', async () => {
  const service = spawnIsolatedWorker(echoSpec, { modulePath: guest.modulePath })
  try {
    expect(await service.api.echo('hello')).toBe('hello')
  } finally {
    await service.dispose()
  }
}, 20_000)

describe.each(['module', 'resolver'])('worker conformance: %s', (shape) => {
  const options = (): SpawnIsolatedWorkerOptions =>
    shape === 'module'
      ? { modulePath: guest.modulePath }
      : { spawn: () => new Worker(guest.modulePath) }

  it('streams, emits events, aborts, and reports errors', async () => {
    const svc = spawnIsolatedWorker(echoSpec, options())
    try {
      const events: number[] = []
      const unsubscribe = svc.on('progress', (v) => events.push(v))
      const reader = svc.api.counter(3).getReader()
      const values: number[] = []
      while (true) {
        const next = await reader.read()
        if (next.done) break
        values.push(next.value)
      }
      expect(values).toEqual([0, 1, 2])
      expect(events).toEqual([0, 1, 2])
      unsubscribe()
      const ac = new AbortController()
      const pending = svc.api.hang(ac.signal)
      ac.abort()
      await expect(pending).rejects.toBeInstanceOf(Error)
      await expect(svc.api.fail('boom')).rejects.toThrow('boom')
    } finally {
      await svc.dispose()
    }
  }, 20_000)

  it('preserves structured data and invokes async callbacks', async () => {
    const svc = spawnIsolatedWorker(echoSpec, options())
    try {
      const bytes = await svc.api.echo(new Float32Array([1.5, 2.5]))
      expect(bytes).toBeInstanceOf(Float32Array)
      expect(Array.from(bytes as Float32Array)).toEqual([1.5, 2.5])
      expect(await svc.api.echo(new Map([['a', 1]]))).toEqual(new Map([['a', 1]]))
      expect(await svc.api.invoke({ onProgress: async (n) => n * 2 })).toBe(6)
    } finally {
      await svc.dispose()
    }
  }, 20_000)

  it('reports crashes, recycles, and disposes idempotently', async () => {
    let count = 0
    const svc = spawnIsolatedWorker(echoSpec, {
      spawn: () => {
        count++
        return new Worker(guest.modulePath)
      },
    })
    try {
      await svc.api.echo('ready')
      const crashed = new Promise<number | null | undefined>((resolve) => {
        svc.onCrash((info) => resolve(info.code))
        void svc.api.die(7).catch(() => {})
      })
      expect(await crashed).toBe(7)
      expect(svc.state).toBe('crashed')
      await expect(svc.api.echo('x')).rejects.toBeInstanceOf(E_ISOLATED_CRASHED)
      await svc.recycle()
      expect(await svc.api.echo('again')).toBe('again')
      expect(count).toBe(2)
    } finally {
      await svc.dispose()
    }
    expect(svc.state).toBe('disposed')
    await expect(svc.dispose()).resolves.toBeUndefined()
  }, 20_000)
})

it('applies configured decode limits to worker results', async () => {
  registerAdkEncodables()
  const media = Media.toolGenerated({
    kind: 'image',
    mimeType: 'image/png',
    filename: 'x.png',
    reader: inMemoryMediaReader(new Uint8Array(4096)),
  })
  const svc = spawnIsolatedWorker(echoSpec, {
    modulePath: guest.modulePath,
    disposeGraceMs: 10,
    decodeLimits: { maxInflatedBytes: 1024 },
  })
  try {
    await expect(svc.api.echo(media)).rejects.toThrow()
  } finally {
    await svc.dispose()
  }
}, 20_000)

it('routes hostcalls over the worker channel', async () => {
  const transport = createWorkerThreadsTransport(workerHostcallSpec, {
    modulePath: hostcallGuest.modulePath,
  })
  const port = await transport.connect()
  const endpoint = new HostEndpoint(
    port,
    {},
    { handlers: new Map([['test', (args) => ({ enc: 'raw' as const, v: args[0] })]]) }
  )
  try {
    const result = await endpoint.call('run', []).promise
    expect(result).toEqual({ enc: 'raw', v: { enc: 'raw', v: { enc: 'raw', v: 'request' } } })
  } finally {
    endpoint.terminate('done')
    await transport.terminate()
  }
}, 20_000)

it('invokes synchronous callbacks and rejects late calls', async () => {
  const svc = spawnIsolatedWorker(syncWorkerSpec, {
    modulePath: syncGuest.modulePath,
    callbacks: 'sync',
    disposeGraceMs: 10,
  })
  try {
    expect(await svc.api.run((n) => n * 2)).toBe(7)
    await svc.api.save(() => 1)
    expect(await svc.api.late()).toContain('released')
  } finally {
    await svc.dispose()
  }
}, 20_000)

it('awaits asynchronous host callbacks and propagates callback failures in sync mode', async () => {
  const svc = spawnIsolatedWorker(syncWorkerSpec, {
    modulePath: syncGuest.modulePath,
    callbacks: 'sync',
    disposeGraceMs: 10,
  })
  try {
    expect(
      await svc.api.run(async (n) => {
        await new Promise((resolve) => setTimeout(resolve, 10))
        return n * 2
      })
    ).toBe(7)
    expect(await svc.api.twice((n) => n * 2)).toEqual([6, 8])
    await expect(
      svc.api.run(() => {
        throw new Error('sync failure')
      })
    ).rejects.toThrow('sync failure')
    await expect(
      svc.api.run(async () => {
        throw new Error('async failure')
      })
    ).rejects.toThrow('async failure')
  } finally {
    await svc.dispose()
  }
}, 20_000)

it('reports oversized synchronous callback results', async () => {
  const svc = spawnIsolatedWorker(syncWorkerSpec, {
    modulePath: syncGuest.modulePath,
    callbacks: 'sync',
    syncCallbackMaxBytes: 256,
    disposeGraceMs: 10,
  })
  try {
    await expect(
      svc.api.run(() => Array.from({ length: 3000 }, (_, i) => `${i}-${Math.random()}`))
    ).rejects.toThrow('exceeds syncCallbackMaxBytes')
  } finally {
    await svc.dispose()
  }
}, 20_000)

it('times out synchronous callbacks', async () => {
  const svc = spawnIsolatedWorker(syncWorkerSpec, {
    modulePath: syncGuest.modulePath,
    callbacks: 'sync',
    syncCallbackTimeoutMs: 30,
    disposeGraceMs: 10,
  })
  try {
    await expect(svc.api.run(() => new Promise(() => {}))).rejects.toThrow('timed out')
  } finally {
    await svc.dispose()
  }
}, 20_000)

it('validates the spawn shape and advertises sync callbacks', () => {
  expect(() => createWorkerThreadsTransport(echoSpec, {} as SpawnIsolatedWorkerOptions)).toThrow()
  expect(() =>
    createWorkerThreadsTransport(echoSpec, {
      modulePath: guest.modulePath,
      spawn: () => new Worker(guest.modulePath),
    } as unknown as SpawnIsolatedWorkerOptions)
  ).toThrow()
  const options = { modulePath: guest.modulePath, callbacks: 'sync' as const }
  expect(createWorkerThreadsTransport(echoSpec, options).supportsSyncCallbacks).toBe(
    typeof SharedArrayBuffer !== 'undefined'
  )
})
