import { createCompartmentRuntime } from './compartment'
import type { GuestLimits } from '../types'
import type { GuestRuntimeLike } from './ses_contracts'

/**
 * In-process runtime factory for environments where SES is available.
 * @param globals - Callable endowments exposed to the compartment.
 * @param limits - Guest limits applied by the compartment runtime.
 * @param modules - Module endowments supplied to the compartment.
 * @param hostLockdown - Whether process-global host lockdown is permitted.
 * @returns A runtime that spawns in-process SES compartments.
 */
export const createGuestRuntime = async (
  globals: Record<string, (...args: unknown[]) => unknown>,
  limits: GuestLimits,
  modules: Record<string, unknown> = {},
  hostLockdown = true
): Promise<GuestRuntimeLike> => ({
  async spawn() {
    return createCompartmentRuntime(globals, limits, modules, hostLockdown)
  },
})
