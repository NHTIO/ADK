import { Worker } from 'node:worker_threads'
import { isInstanceOf } from '@nhtio/adk/guards'
import { createIsolatedService, E_INVALID_ISOLATION_OPTIONS } from '@nhtio/adk/batteries/isolation'
import type { WorkerOptions } from 'node:worker_threads'
import type {
  CrashInfo,
  IsolatedService,
  IsolatedServiceOptions,
  IsolatedServiceSpec,
  IsolationTransport,
  PortLike,
} from '@nhtio/adk/batteries/isolation'

/** Creates a fresh worker for each connection. */
export type WorkerResolver = (ctx: { spec: IsolatedServiceSpec }) => Worker | Promise<Worker>

/** Worker creation and service options. Specify exactly one of modulePath and spawn. */
export type SpawnIsolatedWorkerOptions = IsolatedServiceOptions &
  (
    | { modulePath: string | URL; workerOptions?: WorkerOptions; spawn?: never }
    | { spawn: WorkerResolver; modulePath?: never; workerOptions?: never }
  )

/**
 * Build a worker_threads transport. Synchronous callbacks require SharedArrayBuffer.
 *
 * @param spec - Service spec passed to a custom worker resolver.
 * @param options - Worker module or resolver and host settings.
 * @returns A transport that spawns and monitors worker threads.
 */
export const createWorkerThreadsTransport = <S extends IsolatedServiceSpec>(
  spec: S,
  options: SpawnIsolatedWorkerOptions
): IsolationTransport => {
  if (
    (!options.modulePath && !options.spawn) ||
    (options.modulePath && options.spawn) ||
    (options.workerOptions && !options.modulePath) ||
    (options.spawn && typeof options.spawn !== 'function') ||
    (options.modulePath &&
      typeof options.modulePath !== 'string' &&
      !isInstanceOf(options.modulePath, 'URL', URL))
  ) {
    throw new E_INVALID_ISOLATION_OPTIONS([
      'Specify exactly one valid modulePath or spawn; workerOptions requires modulePath',
    ])
  }
  let worker: Worker | undefined
  let detach: (() => void) | undefined
  const listeners = new Set<(info: CrashInfo) => void>()
  return {
    supportsSyncCallbacks: typeof SharedArrayBuffer !== 'undefined',
    connect: async (): Promise<PortLike> => {
      const spawned = options.spawn
        ? await options.spawn({ spec })
        : new Worker(options.modulePath!, options.workerOptions)
      worker = spawned
      let reported = false
      const crash = (reason: string, code: number | null): void => {
        if (reported) return
        reported = true
        for (const listener of listeners) listener({ reason, code, signal: null })
      }
      const onExit = (code: number): void => crash(`worker thread exited with code ${code}`, code)
      const onError = (error: Error): void => crash(error.message, null)
      spawned.on('exit', onExit)
      spawned.on('error', onError)
      detach = () => {
        spawned.off('exit', onExit)
        spawned.off('error', onError)
      }
      return {
        post: (message) => spawned.postMessage(message),
        onMessage: (fn) => {
          spawned.on('message', fn)
          return () => {
            spawned.off('message', fn)
          }
        },
      }
    },
    terminate: async () => {
      detach?.()
      detach = undefined
      const current = worker
      worker = undefined
      if (current) await current.terminate()
    },
    onCrash: (fn) => {
      listeners.add(fn)
      return () => {
        listeners.delete(fn)
      }
    },
  }
}

/**
 * Create an isolated service backed by a fresh worker thread.
 *
 * @param spec - Service spec describing the worker facade.
 * @param options - Worker creation and host settings.
 * @returns An isolated service backed by a worker thread.
 */
export const spawnIsolatedWorker = <S extends IsolatedServiceSpec>(
  spec: S,
  options: SpawnIsolatedWorkerOptions
): IsolatedService<S> => {
  const transport = createWorkerThreadsTransport(spec, options)
  const keys = new Set(['modulePath', 'workerOptions', 'spawn'])
  const hostOptions = Object.fromEntries(
    Object.entries(options).filter(([key]) => !keys.has(key))
  ) as IsolatedServiceOptions
  return createIsolatedService(spec, transport, hostOptions)
}
