import { decode } from '@nhtio/encoder'
import { describe, expect, it } from 'vitest'
import {
  createIsolatedService,
  defineIsolatedService,
  method,
  type HostToGuestEnvelope,
  type PortLike,
} from '@nhtio/adk/batteries/isolation'

describe('synchronous callback host', () => {
  it.each([false, true])(
    'writes a callback result or size error (oversized=%s)',
    async (oversized) => {
      let listener: (message: unknown) => void = () => {}
      let buffer: SharedArrayBuffer | undefined
      const port: PortLike = {
        onMessage: (fn) => {
          listener = fn
          return () => {}
        },
        post: (raw) => {
          const message = raw as HostToGuestEnvelope
          if (message.t !== 'call') return
          buffer = message.syncCallback!.buffer
          const cbId = message.args[0].callbacks![0].cbId
          listener({ t: 'cb', id: 'cb1', callId: message.id, cbId, args: [] })
          const poll = (): void => {
            const header = new Int32Array(buffer!, 0, 2)
            if (!Atomics.load(header, 0)) {
              setTimeout(poll, 1)
              return
            }
            const text = new TextDecoder().decode(
              new Uint8Array(buffer!, 8, Atomics.load(header, 1))
            )
            if (oversized) {
              expect(Atomics.load(header, 0)).toBe(2)
              expect(text).toContain('exceeds syncCallbackMaxBytes')
            } else {
              expect(Atomics.load(header, 0)).toBe(1)
              expect(decode(text, { allowFunctions: false })).toEqual({
                enc: 'raw',
                v: 42,
              })
            }
            listener({
              t: 'result',
              id: message.id,
              ok: true,
              value: { enc: 'raw', v: null },
            })
          }
          setTimeout(poll, 1)
        },
      }
      const spec = defineIsolatedService({
        name: 'sync',
        methods: { run: method<[() => unknown], void>() },
      })
      const service = createIsolatedService(
        spec,
        {
          supportsSyncCallbacks: true,
          connect: async () => {
            setTimeout(() => listener({ t: 'ready', encoderAvailable: true }), 0)
            return port
          },
          terminate: async () => {},
          onCrash: () => () => {},
        },
        { callbacks: 'sync', syncCallbackMaxBytes: 4096, disposeGraceMs: 1 }
      )
      await service.api.run(() =>
        oversized ? Array.from({ length: 10000 }, (_, i) => `${i}-${Math.random()}`) : 42
      )
      expect(buffer?.byteLength).toBe(4104)
      await service.dispose()
    }
  )
})
