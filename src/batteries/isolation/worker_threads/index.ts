/**
 * @module @nhtio/adk/batteries/isolation/worker_threads
 *
 * Node-only worker thread transport. A worker thread shares the host process, so a native crash or
 * V8 fatal error can take the host down. Prefer child_process for untrusted or native-heavy guests.
 */
export {
  createWorkerThreadsTransport,
  spawnIsolatedWorker,
  type WorkerResolver,
  type SpawnIsolatedWorkerOptions,
} from './transport'
export { serveIsolatedWorker, serveIsolatedWorker as serveIsolated } from './serve'
