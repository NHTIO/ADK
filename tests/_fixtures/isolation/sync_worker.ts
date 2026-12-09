import { syncWorkerSpec } from './sync_worker_spec'
import { serveIsolatedWorker } from '@nhtio/adk/batteries/isolation/worker_threads'

let saved: (() => unknown) | undefined
serveIsolatedWorker(syncWorkerSpec, () => ({
  run: (callback: (n: number) => unknown) => {
    const value = callback(3)
    return typeof value === 'number' ? value + 1 : value
  },
  twice: (callback: (n: number) => unknown) => [callback(3), callback(4)],
  save: (callback: () => unknown) => {
    saved = callback
  },
  late: () => {
    try {
      saved?.()
      return 'unexpected success'
    } catch (error) {
      return (error as Error).message
    }
  },
}))
