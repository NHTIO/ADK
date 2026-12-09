import { method, resolveIsolatedServiceSpec } from '@nhtio/adk/batteries/isolation'

export const syncWorkerSpec = resolveIsolatedServiceSpec({
  name: 'sync-worker',
  methods: {
    run: method<[(n: number) => unknown], unknown>(),
    twice: method<[(n: number) => unknown], unknown[]>(),
    save: method<[() => unknown], void>(),
    late: method<[], string>(),
  },
})
