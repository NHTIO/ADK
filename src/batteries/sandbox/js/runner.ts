import { createGuestRuntime } from './service'
import { resolveGuestLimits } from './validation'
import type { GuestOutcome } from '../types'
import type { GuestGlobal, GuestRuntimeLike } from './ses_contracts'

/**
 * Host runner that retains capability implementations and exposes only enumerated names.
 * @param globals - Named host capabilities bound to each spawn's abort signal.
 * @param limits - Guest limits passed to the runtime.
 * @param modules - Module endowments supplied to the guest.
 * @param hostLockdown - Whether the in-process runtime may lock down the host realm.
 * @returns A runtime that binds host capabilities when spawning a guest.
 */
export const createGuestRunner = async (
  globals: Record<string, GuestGlobal>,
  limits = resolveGuestLimits(),
  modules: Record<string, unknown> = {},
  hostLockdown = true
): Promise<GuestRuntimeLike> => {
  return {
    async spawn(options): Promise<Awaited<ReturnType<GuestRuntimeLike['spawn']>>> {
      const implementations: Record<string, (...args: unknown[]) => unknown> = {}
      for (const [name, declaration] of Object.entries(globals))
        implementations[name] = (...args: unknown[]) =>
          declaration.fn(args, options.signal ?? new AbortController().signal)
      const runtime = await createGuestRuntime(implementations, limits, modules, hostLockdown)
      return runtime.spawn(options)
    },
  }
}
/**
 * Type-only terminal outcome helper.
 * @param value - Candidate checked for the duration field of a guest outcome.
 * @returns Whether the value is an object with a duration field.
 */
export const isGuestOutcome = (value: unknown): value is GuestOutcome =>
  Boolean(value && typeof value === 'object' && 'durationMs' in value)
