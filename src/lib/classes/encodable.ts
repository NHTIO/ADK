/**
 * The snapshot type a primitive's `[ENCODE_METHOD]()` returns.
 *
 * @module
 *
 * @remarks
 * Deliberately decoupled from `@nhtio/encoder`'s own `Encodable` type: the primitives live in the core
 * and implement the encoder contract via raw `Symbol.for()` keys (the "Option B" zero-dependency opt-in),
 * so the core must not type-depend on the optional encoder peer — a consumer who never installs
 * `@nhtio/encoder` must still be able to type-check against `@nhtio/adk`.
 *
 * A snapshot is whatever the encoder can serialise: primitives, plain objects, arrays, `Map`, `Set`,
 * `bigint`, typed arrays, `Date`, Luxon values, and *other registered custom-class instances* (which is
 * why this is intentionally broad — a `Message` snapshot legitimately holds live `Tokenizable` /
 * `Identity` / `Media` instances, and the encoder recurses into them). `unknown` is the honest type: the
 * encoder validates serialisability at runtime and throws `E_UNENCODABLE_VALUE` on anything it cannot
 * handle. The alias exists for intent and readability, not for compile-time enforcement.
 */
import { isInstanceOf } from '../utils/guards'
import { ENCODE_METHOD } from '../utils/encoder_symbols'

export type AdkEncodableSnapshot = unknown

/**
 * Reject function values in a snapshot before handing it to the encoder.
 *
 * @param snapshot - Snapshot to validate, including nested data fields.
 * @returns The unchanged snapshot.
 * @throws TypeError when a function appears in the data.
 */
export function dataOnlySnapshot<T>(snapshot: T): T {
  const seen = new WeakSet<object>()
  const visit = (value: unknown): void => {
    if (typeof value === 'function') {
      throw new TypeError('ADK snapshots cannot contain function values')
    }
    if (value === null || typeof value !== 'object' || seen.has(value)) return
    seen.add(value)
    if (isInstanceOf(value, 'Map', Map)) {
      for (const [key, entry] of value) {
        visit(key)
        visit(entry)
      }
    } else if (isInstanceOf(value, 'Set', Set)) {
      for (const entry of value) visit(entry)
    } else {
      const method = (value as { [ENCODE_METHOD]?: unknown })[ENCODE_METHOD]
      if (typeof method !== 'function') for (const entry of Object.values(value)) visit(entry)
    }
  }
  visit(snapshot)
  return snapshot
}
