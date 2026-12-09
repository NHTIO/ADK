import { method, resolveIsolatedServiceSpec } from '@nhtio/adk/batteries/isolation'

export const workerHostcallSpec = resolveIsolatedServiceSpec({
  name: 'worker-hostcall',
  methods: { run: method<[], unknown>() },
})
