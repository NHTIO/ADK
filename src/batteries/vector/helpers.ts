/**
 * Helper utilities for the vector storage provider battery.
 *
 * @module @nhtio/adk/batteries/vector/helpers
 */

import type { DistanceMetric } from './types'

/** Whether a raw backend score is a similarity (higher = closer) or a distance (lower = closer). */
export type ScoreKind = 'similarity' | 'distance'

/**
 * Clamp `n` into the inclusive `[0, 1]` range.
 * @param n - Number to clamp.
 * @returns The number bounded between zero and one.
 */
export const clamp01 = (n: number): number => Math.min(1, Math.max(0, n))

/**
 * Normalize a backend's raw score into a `[0, 1]` similarity where higher is closer, accounting for
 * the distance metric and whether the raw value is a similarity or a distance.
 *
 * @param raw - The backend's raw score.
 * @param metric - The distance metric the score was computed under.
 * @param kind - Whether `raw` is a similarity or a distance.
 * @returns The normalized similarity in `[0, 1]`.
 */
export const normalizeScore = (raw: number, metric: DistanceMetric, kind: ScoreKind): number => {
  if (metric === 'cosine') {
    if (kind === 'similarity') {
      return clamp01((raw + 1) / 2)
    } else {
      const sim = 1 - raw
      return clamp01((sim + 1) / 2)
    }
  } else if (metric === 'dot') {
    if (kind === 'similarity') {
      return clamp01(1 / (1 + Math.exp(-raw)))
    } else {
      return clamp01(1 / (1 + Math.exp(raw)))
    }
  } else if (metric === 'euclidean') {
    const d = Math.max(0, raw)
    return clamp01(1 / (1 + d))
  } else {
    return clamp01(raw)
  }
}

/**
 * Look up the adapter-specific value for `metric` in a complete metric→value map.
 * @param metric - Distance metric used for vector comparisons.
 * @param map - Adapter values keyed by distance metric.
 * @returns The value associated with the selected metric.
 */
export const mapMetric = <T>(metric: DistanceMetric, map: Record<DistanceMetric, T>): T =>
  map[metric]

/**
 * `true` if `vector`'s length matches `expected` (or `expected` is undefined).
 * @param vector - Vector whose length is checked.
 * @param expected - Required dimension count, or undefined to accept any length.
 * @returns Whether the vector has the required length.
 */
export const dimensionsMatch = (vector: number[], expected: number | undefined): boolean =>
  expected === undefined ? true : vector.length === expected

/**
 * `true` if `vector` is an array of finite numbers (no NaN/Infinity).
 * @param vector - Vector to inspect for non-finite components.
 * @returns Whether every component is a finite number.
 */
export const isFiniteVector = (vector: number[]): boolean =>
  Array.isArray(vector) && vector.every((n) => typeof n === 'number' && Number.isFinite(n))

/** Metadata keys that resolve through the prototype chain rather than an own property. */
const UNSAFE_METADATA_KEYS = new Set(['__proto__', 'prototype', 'constructor'])

/**
 * Strip `__proto__`/`prototype`/`constructor` keys from caller-supplied metadata before an
 * adapter spreads or assigns it onto a record bound for storage. Every adapter's own-object
 * targets (`{}` literals) are already immune to prototype reassignment, but a stray
 * `__proto__`-keyed record would otherwise round-trip verbatim through storage and back out
 * to a caller — this keeps the stored shape honest regardless.
 * @param metadata - Caller-supplied metadata to sanitize, if present.
 * @returns Metadata without unsafe keys, preserving the original when no keys are removed.
 */
export const sanitizeMetadata = <T extends Record<string, unknown> | undefined>(metadata: T): T => {
  if (!metadata) return metadata
  let clean: Record<string, unknown> | undefined
  for (const key of Object.keys(metadata)) {
    if (UNSAFE_METADATA_KEYS.has(key)) {
      clean ??= { ...metadata }
      delete clean[key]
    }
  }
  return (clean ?? metadata) as T
}
