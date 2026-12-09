import { workerHostcallSpec } from './worker_hostcall_spec'
import { serveIsolated } from '@nhtio/adk/batteries/isolation/worker_threads'

serveIsolated(workerHostcallSpec, ({ hostcall }) => ({
  run: async () => {
    const result = await hostcall('test', [{ enc: 'raw', v: 'request' }])
    return result
  },
}))
