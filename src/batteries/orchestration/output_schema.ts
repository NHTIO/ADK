import { validator } from '@nhtio/validation'
import type { Schema } from '@nhtio/validation'

/** A data-only schema for a reason node's output. Patterns use a conservative regular-expression subset. */
export interface OutputSchema {
  /** Value kind. */
  type: 'string' | 'number' | 'integer' | 'boolean' | 'array' | 'object' | 'enum'
  /** Whether the value is required. */
  required?: boolean
  /** Human-readable description. */
  description?: string
  /** Minimum length or numeric value. */
  min?: number
  /** Maximum length or numeric value. */
  max?: number
  /** Conservative regular expression for strings. */
  pattern?: string
  /** Allowed enum values. */
  values?: (string | number | boolean | null)[]
  /** Array element schema. */
  of?: OutputSchema
  /** Object field schemas. */
  fields?: Record<string, OutputSchema>
}

function validatePattern(pattern: string): string | undefined {
  // Parse the deliberately small grammar into quantified atoms. Groups, alternation, and
  // backreferences/lookarounds are excluded; character classes and escaped atoms are supported.
  const atoms: {
    start: number
    end: number
    quant: { unbounded: boolean; optional: boolean } | undefined
    set: { include?: Set<string>; exclude?: Set<string> } | 'any'
  }[] = []
  const atomSet = (raw: string): { include?: Set<string>; exclude?: Set<string> } | 'any' => {
    if (raw === '.') return 'any'
    if (raw === '\\d') return { include: new Set('0123456789') }
    if (raw === '\\w')
      return {
        include: new Set('abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_'),
      }
    if (raw === '\\s') return { include: new Set(' \t\n\r\f\v') }
    if (raw === '\\S') return { exclude: new Set(' \t\n\r\f\v') }
    if (/^\\[DW]$/.test(raw)) return 'any'
    if (raw.startsWith('[')) {
      const negated = raw[1] === '^'
      const chars = new Set<string>()
      const body = raw.slice(negated ? 2 : 1, -1)
      // Unknown class escapes cannot safely be approximated as literal characters.
      if (/\\[SwWD]/.test(body)) return 'any'
      for (let i = 0; i < body.length; i++) {
        if (body[i] === '\\') {
          i++
          if (i < body.length && body[i] === 'd')
            '0123456789'.split('').forEach((c) => chars.add(c))
          else if (body[i] === 's') ' \t\n\r\f\v'.split('').forEach((c) => chars.add(c))
          else if (i < body.length) chars.add(body[i]!)
        } else if (body[i + 1] === '-' && body[i + 2] !== undefined) {
          for (let c = body.charCodeAt(i); c <= body.charCodeAt(i + 2)!; c++)
            chars.add(String.fromCharCode(c))
          i += 2
        } else chars.add(body[i]!)
      }
      return negated ? { exclude: chars } : { include: chars }
    }
    if (raw.startsWith('\\')) return { include: new Set(raw.slice(1)) }
    return { include: new Set(raw) }
  }
  let i = 0
  while (i < pattern.length) {
    const start = i
    let raw: string
    if (pattern[i] === '(' || pattern[i] === ')' || pattern[i] === '|')
      return 'Unsafe output schema pattern'
    if (pattern[i] === '\\') {
      raw = pattern.slice(i, i + 2)
      if (
        /[1-9]/.test(pattern[i + 1] ?? '') ||
        pattern[i + 1] === 'k' ||
        pattern[i + 1] === 'p' ||
        pattern[i + 1] === 'P'
      )
        return 'Unsafe output schema pattern'
      i += 2
    } else if (pattern[i] === '[') {
      let j = i + 1
      if (pattern[j] === '^') j++
      if (pattern[j] === ']') j++
      while (j < pattern.length && pattern[j] !== ']') {
        if (pattern[j] === '\\\\') j++
        j++
      }
      if (j >= pattern.length) return 'Invalid output schema pattern'
      raw = pattern.slice(i, j + 1)
      i = j + 1
    } else if (pattern[i] === '^' || pattern[i] === '$') {
      i++
      continue
    } else {
      raw = pattern[i]!
      i++
    }
    let quant: { unbounded: boolean; optional: boolean } | undefined
    if (i < pattern.length && '*+?'.includes(pattern[i]!)) {
      quant = {
        unbounded: pattern[i] !== '?',
        optional: pattern[i] === '?' || pattern[i] === '*',
      }
      i++
    } else if (pattern[i] === '{') {
      const match = /^\{(\d+)(?:,(\d*))?\}/.exec(pattern.slice(i))
      if (!match) return 'Invalid output schema pattern'
      const n = Number(match[1])
      const m = match[2] === undefined || match[2] === '' ? undefined : Number(match[2])
      if (n > 100 || (m !== undefined && (m > 100 || m < n))) return 'Unsafe output schema pattern'
      quant = { unbounded: match[2] === '', optional: n === 0 }
      i += match[0].length
    }
    atoms.push({ start, end: i, quant, set: atomSet(raw) })
  }
  const overlaps = (
    a: { include?: Set<string>; exclude?: Set<string> } | 'any',
    b: { include?: Set<string>; exclude?: Set<string> } | 'any'
  ): boolean => {
    if (a === 'any' || b === 'any') return true
    if (a.include && b.include) return [...a.include].some((c) => b.include!.has(c))
    if (a.include && b.exclude) return [...a.include].some((c) => !b.exclude!.has(c))
    if (a.exclude && b.include) return [...b.include].some((c) => !a.exclude!.has(c))
    return true
  }
  if (!pattern.startsWith('^') && atoms.some((atom) => atom.quant?.unbounded))
    return 'Unsafe output schema pattern'
  for (let j = 0; j < atoms.length; j++) {
    const first = atoms[j]!
    if (!first.quant?.unbounded) continue
    for (let k = j + 1; k < atoms.length; k++) {
      const next = atoms[k]!
      if (k === j + 1 && next.quant && overlaps(first.set, next.set))
        return 'Unsafe output schema pattern'
      if (next.quant?.unbounded && overlaps(first.set, next.set)) {
        const anchored = atoms
          .slice(j + 1, k)
          .some(
            (atom) =>
              !atom.quant &&
              atom.set !== 'any' &&
              atom.set.include?.size === 1 &&
              !overlaps(atom.set, first.set) &&
              !overlaps(atom.set, next.set)
          )
        if (!anchored) return 'Unsafe output schema pattern'
      }
    }
  }
  try {
    new RegExp(pattern)
  } catch {
    return 'Invalid output schema pattern'
  }
  return undefined
}

/** Validate and compile a declarative output schema. Throws TypeError for invalid definitions.
 * @param input Untrusted declarative schema
 * @returns A validation schema
 */
export function compileOutputSchema(input: unknown): Schema {
  let count = 0
  const visit = (value: unknown, depth: number, path: string): Schema => {
    const fail = (message: string): never => {
      throw new TypeError(`${path}: ${message}`)
    }
    if (
      depth > 8 ||
      ++count > 256 ||
      !value ||
      typeof value !== 'object' ||
      Array.isArray(value) ||
      Object.getPrototypeOf(value) !== Object.prototype
    )
      fail('Invalid output schema')
    const node = value as Record<string, unknown>
    const type = node.type
    const keys: Record<string, string[]> = {
      string: ['min', 'max', 'pattern'],
      number: ['min', 'max'],
      integer: ['min', 'max'],
      boolean: [],
      array: ['min', 'max', 'of'],
      object: ['fields'],
      enum: ['values'],
    }
    if (
      typeof type !== 'string' ||
      !Object.hasOwn(keys, type) ||
      Object.keys(node).some((k) => !['type', 'required', 'description', ...keys[type]].includes(k))
    )
      fail('Invalid output schema keys or type')
    if (node.required !== undefined && typeof node.required !== 'boolean') fail('Invalid required')
    if (
      node.description !== undefined &&
      (typeof node.description !== 'string' || node.description.length > 1024)
    )
      fail('Invalid description')
    for (const key of ['min', 'max']) {
      const n = node[key]
      if (
        n !== undefined &&
        (typeof n !== 'number' ||
          !Number.isFinite(n) ||
          ((type === 'string' || type === 'array') && (!Number.isInteger(n) || n < 0)))
      )
        fail('Invalid bound')
    }
    if (typeof node.min === 'number' && typeof node.max === 'number' && node.min > node.max)
      fail('Invalid bounds')
    let schema: Schema
    if (type === 'string') {
      let s = validator.string()
      if (typeof node.min === 'number') s = s.min(node.min)
      if (typeof node.max === 'number') s = s.max(node.max)
      if (node.pattern !== undefined) {
        if (typeof node.pattern !== 'string' || node.pattern.length > 256)
          fail('Unsafe output schema pattern')
        const patternError = validatePattern(node.pattern as string)
        if (patternError) fail(patternError)
        try {
          s = s.pattern(new RegExp(node.pattern as string))
        } catch {
          fail('Invalid output schema pattern')
        }
      }
      schema = s
    } else if (type === 'number' || type === 'integer') {
      let s = validator.number()
      if (type === 'integer') s = s.integer()
      if (typeof node.min === 'number') s = s.min(node.min)
      if (typeof node.max === 'number') s = s.max(node.max)
      schema = s
    } else if (type === 'boolean') schema = validator.boolean()
    else if (type === 'array') {
      let s = validator.array().items(visit(node.of, depth + 1, `${path}.of`).optional())
      if (typeof node.min === 'number') s = s.min(node.min)
      if (typeof node.max === 'number') s = s.max(node.max)
      schema = s
    } else if (type === 'object') {
      if (
        !node.fields ||
        typeof node.fields !== 'object' ||
        Array.isArray(node.fields) ||
        Object.getPrototypeOf(node.fields) !== Object.prototype
      )
        fail('Invalid output schema fields')
      const fields: Record<string, Schema> = {}
      for (const [key, field] of Object.entries(node.fields as Record<string, unknown>)) {
        if (['__proto__', 'constructor', 'prototype'].includes(key)) fail('Invalid field name')
        fields[key] = visit(field, depth + 1, `${path}.fields.${key}`)
      }
      schema = validator.object(fields).unknown(false)
    } else {
      if (
        !Array.isArray(node.values) ||
        node.values.length === 0 ||
        node.values.length > 256 ||
        node.values.some(
          (v) =>
            v !== null &&
            typeof v !== 'string' &&
            typeof v !== 'boolean' &&
            (typeof v !== 'number' || !Number.isFinite(v))
        )
      )
        fail('Invalid enum values')
      schema = validator
        .any()
        .optional()
        .valid(...(node.values as (string | number | boolean | null)[]))
    }
    if (node.description !== undefined) schema = schema.description(node.description as string)
    return node.required ? schema.required() : schema.optional()
  }
  return visit(input, 1, 'outputSchema')
}
