import { parentPort } from 'node:worker_threads'
import { E_ISOLATION_UNSUPPORTED_ENV, serveIsolatedOverPort } from '@nhtio/adk/batteries/isolation'
import type {
  IsolatedImplementationFactory,
  IsolatedServiceSpec,
  ServeIsolatedOptions,
} from '@nhtio/adk/batteries/isolation'

/**
 * Serve a specification over the current worker thread's parent port.
 *
 * @param spec - Declared service methods, streams, and events.
 * @param factory - Builds the guest implementation with host capabilities.
 * @param options - Guest codec and observability settings.
 * @returns A stop function that tears down the guest endpoint.
 */
export const serveIsolatedWorker = <S extends IsolatedServiceSpec>(
  spec: S,
  factory: IsolatedImplementationFactory<S>,
  options?: ServeIsolatedOptions
): { stop: () => void } => {
  const port = parentPort
  if (!port) throw new E_ISOLATION_UNSUPPORTED_ENV(['worker thread parentPort is unavailable'])
  return serveIsolatedOverPort(
    spec,
    factory,
    {
      post: (message) => port.postMessage(message),
      onMessage: (fn) => {
        port.on('message', fn)
        return () => {
          port.off('message', fn)
        }
      },
    },
    options
  )
}
