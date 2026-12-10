/**
 * Tiered codec — the cheapest sufficient wire serialization for each call/stream argument and result.
 *
 * @remarks
 * Three tiers, escalating only as far as a given value actually requires:
 *
 * 1. **`raw`** — the value crosses untouched (same reference on a linked in-memory port; structurally
 *    cloned by a real transport). Zero-copy, zero-clone at this layer. Used whenever a value contains
 *    no "exotic" leaf.
 * 2. **Path-encoded raw** — containers are cloned only along paths to exotic leaves. Encoded leaf
 *    strings replace those leaves, and the envelope lists the paths out of band.
 * 3. **`nhtio`** — a whole exotic value (an Error/custom-encodable passed directly as an
 *    argument) is encoded in full via `@nhtio/encoder` (or a BYO codec) and shipped as a plain string.
 *
 * Function arguments use call-scoped callback handles. An exotic leaf is an `Error` or a value the
 * encoder recognizes as a registered custom-encodable. `TypedArray`/`ArrayBuffer`/`DataView`/`Date`/
 * `RegExp`/`Map`/`Set` are treated as OPAQUE traversal leaves — the traverser never descends into their
 * contents (so a huge `Float32Array` costs O(1) traversal step, not O(bytes)) and they ship raw as-is
 * (a linked in-memory port hands the same reference through; a real transport structurally clones or
 * transfers them).
 *
 * The `@nhtio/encoder` peer is OPTIONAL and NEVER statically imported — every reference to it goes
 * through {@link loadEncoder}, a lazy + memoized dynamic `import()` with an injectable seam for tests.
 *
 * Circular references are fine at the `raw` tier (the traverser's `ctx.circular` flag stops descent
 * without escalating). A circular reference reachable only through an exotic leaf's container throws
 * `E_ISOLATION_UNENCODABLE` — the encoder itself cannot represent it either.
 */

import { Traverse, type TraverseContext } from 'neotraverse/modern'
import { isError, isInstanceOf, isObject } from '@nhtio/adk/guards'
import { E_ISOLATION_ENCODER_REQUIRED, E_ISOLATION_UNENCODABLE } from './exceptions'
import type { CodecMode } from './types'
import type { WireError, WireValue } from './protocol'

// ── Encoder peer: lazy + memoized + injectable ──────────────────────────────────────────────────────

/** Decoder resource ceilings; omitted fields use the encoder defaults. */
export interface IsolationDecodeLimits {
  /** Maximum cumulative inflated bytes. */
  maxInflatedBytes?: number
  /** Maximum nested encoding depth. */
  maxDepth?: number
  /** Maximum collection length. */
  maxArrayLength?: number
}

/** The non-generic slice of the encoder API used by the isolation codec. */
export interface EncoderModule {
  /** Encode an arbitrary value to its `@nhtio/encoder` wire string. */
  encode: (value: unknown) => string
  /** Decode a `@nhtio/encoder` wire string back into the original value. */
  decode: (
    encoded: string,
    options?: { allowFunctions: false; limits?: IsolationDecodeLimits }
  ) => unknown
  /** Register a class as custom-encodable so `encode`/`decode` round-trip its instances. */
  registerClass: (ctor: { readonly name: string }) => void
  /** Whether `value` is an instance of a class previously passed to `registerClass`. */
  isCustomEncodable: (value: unknown) => boolean
  /** Whether `value` is an `Error` (or subclass), per the encoder's own classification. */
  isError: (value: unknown) => boolean
}

/** @internal Injectable loader seam so tests can simulate "encoder not installed" deterministically
 *  without actually uninstalling the real (installed) peer. Defaults to the real dynamic import. */
export type EncoderLoader = () => Promise<EncoderModule | undefined>

const defaultEncoderLoader: EncoderLoader = async () => {
  try {
    const [core, guards] = await Promise.all([
      import('@nhtio/encoder'),
      import('@nhtio/encoder/type_guards'),
    ])
    return {
      // The real encoder's `encode`/`decode` are generic over its own `Encodable` union; this codec
      // hands it values of unknown shape, so we narrow both to the codec-local `unknown`-based surface.
      encode: core.encode as EncoderModule['encode'],
      decode: core.decode as EncoderModule['decode'],
      registerClass: core.registerClass as EncoderModule['registerClass'],
      isCustomEncodable: guards.isCustomEncodable,
      isError: guards.isError,
    }
  } catch {
    return undefined
  }
}

let encoderLoader: EncoderLoader = defaultEncoderLoader
let memoizedEncoder: Promise<EncoderModule | undefined> | undefined
let loadedEncoder: EncoderModule | undefined

/**
 * Override the encoder loader for tests (e.g. to simulate "peer not installed"). Pass
 * `undefined` to restore the default real dynamic import. Also clears the memoization cache.
 * @param loader Replacement loader, or undefined to restore the default.
 * @internal
 */
export const setEncoderLoaderForTests = (loader?: EncoderLoader): void => {
  encoderLoader = loader ?? defaultEncoderLoader
  memoizedEncoder = undefined
  loadedEncoder = undefined
}

/**
 * Lazily load (and memoize) the optional `@nhtio/encoder` peer. Resolves `undefined` when absent.
 * @returns A promise for the encoder module, or undefined when unavailable.
 */
const loadEncoder = (): Promise<EncoderModule | undefined> => {
  if (!memoizedEncoder)
    memoizedEncoder = encoderLoader().then((encoder) => (loadedEncoder = encoder))
  return memoizedEncoder
}

/**
 * Whether the encoder peer is currently available. Used to populate `ready.encoderAvailable`.
 * @returns A promise resolving to true when the encoder is available.
 */
export const isEncoderAvailable = async (): Promise<boolean> => (await loadEncoder()) !== undefined

// ── Transfer marker ──────────────────────────────────────────────────────────────────────────────────

const TRANSFER_MARKER = Symbol.for('@nhtio/adk/batteries/isolation:transfer')

interface TransferMarked {
  [TRANSFER_MARKER]: true
  value: unknown
  transferables: unknown[]
}

/**
 * Mark `value` for transfer (rather than clone) across a `postMessage`-based transport — the Web Worker
 * transport unwraps this into the message's transfer list. The codec passes marked values through as
 * `raw` with `transferables` preserved on the {@link WireValue} envelope's `transfer` field. Node
 * transports ignore the marker entirely (structured-clone/pipe semantics don't have a transfer
 * list), so `transfer()` is safe to use in transport-agnostic code that may run over either.
 * @param value Value to send across the transport.
 * @param transferables Objects to include in the transfer list.
 * @returns A marked value that the codec unwraps when sending.
 */
export const transfer = <T>(value: T, transferables: unknown[]): T => {
  const marked: TransferMarked = { [TRANSFER_MARKER]: true, value, transferables }
  return marked as unknown as T
}

const isTransferMarked = (value: unknown): value is TransferMarked =>
  isObject(value) && (value as Record<PropertyKey, unknown>)[TRANSFER_MARKER] === true

// ── Exotic-leaf classification ───────────────────────────────────────────────────────────────────────

/**
 * Opaque-leaf types the traverser must never descend into (checked before the exotic-leaf probe).
 * @param value Value to classify.
 * @returns Whether traversal must stop at this value.
 */
const isOpaqueContainer = (value: unknown): boolean =>
  isInstanceOf(value, 'Date', Date) ||
  isInstanceOf(value, 'RegExp', RegExp) ||
  isInstanceOf(value, 'Map', Map) ||
  isInstanceOf(value, 'Set', Set) ||
  isInstanceOf(value, 'ArrayBuffer', ArrayBuffer) ||
  ArrayBuffer.isView(value) // TypedArrays + DataView

const isPlainError = (value: unknown): value is Error => isError(value)

/** Classify a leaf as exotic (needs encoding) given the currently-loaded encoder (if any). Returns the
 *  escalation reason string for observability, or `undefined` when the leaf is ordinary.
 * @param value Leaf to classify.
 * @param encoder Loaded encoder, if available.
 * @returns The escalation reason, or undefined for an ordinary leaf.
 */
const classifyExotic = (value: unknown, encoder: EncoderModule | undefined): string | undefined => {
  if (typeof value === 'function') return 'function'
  if (encoder ? encoder.isError(value) : isPlainError(value)) return 'error'
  if (encoder && encoder.isCustomEncodable(value)) return 'custom-encodable'
  return undefined
}

// ── Path-clone helper ─────────────────────────────────────────────────────────────────────────────────

/** Clone only the containers along `path` (shallow-clone each ancestor), never the caller's original
 *  object, and never siblings off the path. Returns the new root plus a setter for the leaf at `path`.
 * @param root Root value to clone along the path.
 * @param path Property keys leading to the leaf.
 * @returns The cloned root and a setter for the leaf.
 */
const cloneAlongPath = (
  root: unknown,
  path: PropertyKey[]
): { root: unknown; setLeaf: (value: unknown) => void } => {
  if (path.length === 0) {
    let leafHolder = root
    return {
      root: leafHolder,
      setLeaf: (value) => {
        leafHolder = value
      },
    }
  }
  const shallowClone = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.slice()
    if (node && typeof node === 'object') return { ...(node as Record<PropertyKey, unknown>) }
    return node
  }
  const newRoot = shallowClone(root) as Record<PropertyKey, unknown>
  let cursor: Record<PropertyKey, unknown> = newRoot
  for (let i = 0; i < path.length - 1; i++) {
    const key = path[i]
    const cloned = shallowClone(cursor[key]) as Record<PropertyKey, unknown>
    cursor[key] = cloned
    cursor = cloned
  }
  const lastKey = path[path.length - 1]
  return {
    root: newRoot,
    setLeaf: (value) => {
      cursor[lastKey] = value
    },
  }
}

// ── Encode (per-argument) ────────────────────────────────────────────────────────────────────────────

/** Result of scanning an argument for exotic leaves. */
interface ExoticScan {
  /** Every exotic leaf found, with its path from the argument's root. */
  leaves: Array<{ path: PropertyKey[]; value: unknown; reason: string }>
  /** `true` when a circular reference was found ANYWHERE reachable only via an exotic-leaf subtree
   *  (i.e. traversal reached a cycle while already inside/leading to exotic territory is irrelevant —
   *  what matters is whether the OVERALL value has both a cycle and an exotic leaf, since the encoder
   *  cannot represent either the whole value nor a sentineled fragment that itself cycles back outside
   *  the cloned path). */
  circular: boolean
}

const scanForExotic = (arg: unknown, encoder: EncoderModule | undefined): ExoticScan => {
  const leaves: ExoticScan['leaves'] = []
  let circular = false
  if (arg === null || typeof arg !== 'object') {
    const reason = classifyExotic(arg, encoder)
    if (reason) leaves.push({ path: [], value: arg, reason })
    return { leaves, circular }
  }
  new Traverse(arg).forEach((ctx: TraverseContext, node: unknown) => {
    if (ctx.circular) {
      circular = true
      return
    }
    // Opaque containers (including the root itself, e.g. a bare TypedArray argument): never exotic,
    // block descent so traversal costs O(container) rather than O(bytes) for large typed arrays.
    if (isOpaqueContainer(node)) {
      ctx.block()
      return
    }
    const reason = classifyExotic(node, encoder)
    if (reason) {
      leaves.push({ path: ctx.path.slice(), value: node, reason })
      ctx.block()
    }
  })
  return { leaves, circular }
}

/** Options threaded through {@link encodeArgument} for observability + BYO-codec support. */
export interface CodecContext {
  /** Codec mode/override for this argument (method/stream-level `codec` option). Default `'auto'`. */
  mode?: CodecMode
  /** Called once per exotic leaf found in `'auto'` mode, before encoding it — observability hook seam
   *  (`host.ts`/`serve.ts` wire this to `codec:escalate` reports). Given the ARGUMENT-RELATIVE path
   *  (e.g. `['onProgress']`) and the classification reason. */
  onEscalate?: (path: PropertyKey[], reason: string) => void
  /** Human-readable label for this argument, used in thrown exception messages (e.g. `'args[0]'`). */
  label: string
  /** Register a callback encountered in an outgoing argument. */
  registerCallback?: (callback: (...args: unknown[]) => unknown) => string
}

/**
 * Encode a single call/stream argument (or return value) into a {@link WireValue} per the tiered
 * strategy described in this module's header.
 * @param arg Value to encode.
 * @param ctx Codec mode, label, and optional callback and escalation hooks.
 * @returns A promise for the encoded wire value.
 *
 * @throws {@link @nhtio/adk/batteries/isolation!E_ISOLATION_ENCODER_REQUIRED} when escalation is needed
 *   but no encoder (peer or BYO) is available.
 * @throws {@link @nhtio/adk/batteries/isolation!E_ISOLATION_UNENCODABLE} when a value contains a
 *   circular reference alongside an exotic leaf, or the encoder itself rejects the value.
 */
export const encodeArgument = async (arg: unknown, ctx: CodecContext): Promise<WireValue> => {
  const mode = ctx.mode ?? 'auto'
  const scan = scanForExotic(arg, await loadEncoder())
  const functions = scan.leaves.filter((leaf) => leaf.reason === 'function')
  if (functions.length) {
    if (!ctx.registerCallback)
      throw new TypeError('Isolation function values require a callback context')
    if (scan.circular) throw new E_ISOLATION_UNENCODABLE([ctx.label])
    let replaced = arg
    const callbacks = functions.map((leaf) => {
      const cbId = ctx.registerCallback!(leaf.value as (...args: unknown[]) => unknown)
      const path = leaf.path.map(String)
      if (!path.length) replaced = { cbId }
      else {
        const clone = cloneAlongPath(replaced, leaf.path)
        clone.setLeaf({ cbId })
        replaced = clone.root
      }
      ctx.onEscalate?.(leaf.path, 'callback')
      return { path, cbId }
    })
    const wire = await encodeArgument(replaced, { ...ctx, registerCallback: undefined })
    return { ...wire, callbacks }
  }

  if (mode === 'raw') {
    return toRawWireValue(arg)
  }

  if (typeof mode === 'object') {
    // BYO codec: whole-value encode via the injected functions, verbatim.
    const encoded = await mode.encode(arg)
    return { enc: 'nhtio', v: encoded }
  }

  if (mode === 'encoded') {
    const encoder = await loadEncoder()
    if (!encoder) {
      throw new E_ISOLATION_ENCODER_REQUIRED([ctx.label])
    }
    try {
      return { enc: 'nhtio', v: encoder.encode(arg) }
    } catch (err) {
      throw new E_ISOLATION_UNENCODABLE([ctx.label], { cause: err })
    }
  }

  // mode === 'auto'
  const encoder = await loadEncoder()
  const { leaves, circular } = scanForExotic(arg, encoder)

  if (leaves.length === 0) {
    // No exotic leaves anywhere — including if `arg` itself is circular but plain. Ship raw untouched.
    return toRawWireValue(arg)
  }

  if (circular) {
    // A circular reference co-exists with an exotic leaf — the encoder cannot represent this shape.
    throw new E_ISOLATION_UNENCODABLE([ctx.label])
  }

  if (leaves.length === 1 && leaves[0].path.length === 0) {
    // The WHOLE argument is itself exotic (a bare function/Error/custom-encodable) — encode it directly.
    if (!encoder) throw new E_ISOLATION_ENCODER_REQUIRED([ctx.label])
    ctx.onEscalate?.([], leaves[0].reason)
    try {
      return { enc: 'nhtio', v: encoder.encode(arg) }
    } catch (err) {
      throw new E_ISOLATION_UNENCODABLE([ctx.label], { cause: err })
    }
  }

  if (!encoder) {
    throw new E_ISOLATION_ENCODER_REQUIRED([`${ctx.label}${formatPath(leaves[0].path)}`])
  }

  // Path-clone along each exotic leaf's path ONLY, replacing it with an encoded string. Never
  // mutates the caller's original object; siblings off every exotic path stay untouched (same refs).
  let root = arg
  for (const leaf of leaves) {
    ctx.onEscalate?.(leaf.path, leaf.reason)
    let encodedLeaf: string
    try {
      encodedLeaf = encoder.encode(leaf.value)
    } catch (err) {
      throw new E_ISOLATION_UNENCODABLE([`${ctx.label}${formatPath(leaf.path)}`], { cause: err })
    }
    const { root: newRoot, setLeaf } = cloneAlongPath(root, leaf.path)
    setLeaf(encodedLeaf)
    root = newRoot
  }
  return { enc: 'raw', v: root, paths: leaves.map((leaf) => leaf.path.map(String)) }
}

const formatPath = (path: PropertyKey[]): string =>
  path.length === 0 ? '' : `.${path.map(String).join('.')}`

/** Build a `raw` {@link WireValue}, unwrapping a {@link transfer} marker into the envelope's
 *  `transfer` field when present.
 * @param value Value to wrap, optionally marked for transfer.
 * @returns The raw wire envelope.
 */
const toRawWireValue = (value: unknown): WireValue => {
  if (isTransferMarked(value)) {
    return { enc: 'raw', v: value.value, transfer: value.transferables }
  }
  return { enc: 'raw', v: value }
}

// Custom codecs are untrusted at this boundary, including values nested in collections or instances.
const assertFunctionFree = (root: unknown): void => {
  const seen = new WeakSet<object>()
  const visit = (value: unknown): void => {
    if (typeof value === 'function')
      throw new TypeError('Isolation decoded value contains a function')
    if (value === null || typeof value !== 'object' || seen.has(value)) return
    seen.add(value)
    let isMap = false
    let isSet = false
    try {
      Map.prototype.has.call(value, value)
      isMap = true
    } catch {
      try {
        Set.prototype.has.call(value, value)
        isSet = true
      } catch {
        // Not a native Map or Set; do not inspect its constructor or invoke accessors.
      }
    }
    if (isMap) {
      for (const [key, entry] of Map.prototype.entries.call(value) as MapIterator<
        [unknown, unknown]
      >) {
        visit(key)
        visit(entry)
      }
    } else if (isSet) {
      for (const entry of Set.prototype.values.call(value) as SetIterator<unknown>) visit(entry)
    }
    for (const key of Reflect.ownKeys(value)) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key)
      if (descriptor && 'value' in descriptor) visit(descriptor.value)
    }
  }
  visit(root)
}

// ── Decode (per-argument) ────────────────────────────────────────────────────────────────────────────

/**
 * Decode a wire value, reconstructing only explicitly listed paths.
 * @param wireValue Envelope to decode.
 * @param mode Optional custom codec to use for encoded values.
 * @param label Label used in decoding errors.
 * @param limits Optional decoder resource limits.
 * @returns A promise for the reconstructed value.
 */
export const decodeArgument = async (
  wireValue: WireValue,
  mode: CodecMode | undefined,
  label: string,
  limits?: IsolationDecodeLimits
): Promise<unknown> => {
  if (!wireValue || typeof wireValue !== 'object' || !('v' in wireValue)) {
    throw new TypeError('Malformed isolation wire value')
  }
  if (wireValue.enc === 'nhtio') {
    if (typeof wireValue.v !== 'string') throw new TypeError('Malformed isolation wire value')
    if (typeof mode === 'object') {
      const decoded = await mode.decode(wireValue.v)
      assertFunctionFree(decoded)
      return decoded
    }
    const encoder = await loadEncoder()
    if (!encoder) throw new E_ISOLATION_ENCODER_REQUIRED([label])
    try {
      return encoder.decode(wireValue.v, { allowFunctions: false, limits })
    } catch (err) {
      throw new E_ISOLATION_UNENCODABLE([label], { cause: err })
    }
  }
  if (wireValue.enc !== 'raw') throw new TypeError('Malformed isolation wire value')
  const paths = wireValue.paths === undefined ? [] : wireValue.paths
  if (!Array.isArray(paths)) throw new TypeError('Malformed isolation paths')
  let root = wireValue.v
  const seen = new Set<string>()
  for (const path of paths) {
    if (
      !Array.isArray(path) ||
      !path.length ||
      path.some(
        (key) => typeof key !== 'string' || ['__proto__', 'prototype', 'constructor'].includes(key)
      )
    ) {
      throw new TypeError('Malformed isolation path')
    }
    const key = JSON.stringify(path)
    if (seen.has(key)) throw new TypeError('Duplicate isolation path')
    seen.add(key)
    let value: unknown = root
    for (const part of path) {
      if (!value || typeof value !== 'object' || !Object.hasOwn(value, part))
        throw new TypeError('Malformed isolation path')
      value = (value as Record<string, unknown>)[part]
    }
    if (typeof value !== 'string') throw new TypeError('Malformed isolation path value')
    const encoder = await loadEncoder()
    if (!encoder) throw new E_ISOLATION_ENCODER_REQUIRED([label])
    let decoded: unknown
    try {
      decoded = encoder.decode(value, { allowFunctions: false, limits })
    } catch (err) {
      throw new E_ISOLATION_UNENCODABLE([`${label}${formatPath(path)}`], { cause: err })
    }
    if (!classifyExotic(decoded, encoder)) {
      throw new TypeError('Isolation path does not contain an escalatable value')
    }
    const cloned = cloneAlongPath(root, path)
    cloned.setLeaf(decoded)
    root = cloned.root
  }
  return root
}

/**
 * Encode a synchronous callback argument after the encoder has been loaded.
 * @param value Function-free argument to encode.
 * @returns The encoded wire envelope.
 */
export const encodeSyncCallbackArgument = (value: unknown): WireValue => {
  if (!loadedEncoder) throw new Error('Synchronous callbacks require the isolation encoder')
  assertFunctionFree(value)
  return { enc: 'nhtio', v: loadedEncoder.encode(value) }
}

/**
 * Decode the synchronous response envelope with functions disabled.
 * @param text Encoded response envelope.
 * @param limits Optional decoder resource limits.
 * @returns The decoded callback result.
 */
export const decodeSyncCallbackResult = (text: string, limits?: IsolationDecodeLimits): unknown => {
  if (!loadedEncoder) throw new Error('Synchronous callbacks require the isolation encoder')
  const wire = loadedEncoder.decode(text, { allowFunctions: false, limits }) as WireValue
  if (!wire || typeof wire !== 'object' || !('v' in wire))
    throw new TypeError('Malformed isolation wire value')
  if (wire.enc === 'nhtio') return loadedEncoder.decode(wire.v, { allowFunctions: false, limits })
  if (wire.enc !== 'raw') throw new TypeError('Malformed isolation wire value')
  const paths = wire.paths === undefined ? [] : wire.paths
  if (!Array.isArray(paths)) throw new TypeError('Malformed isolation paths')
  let root = wire.v
  const seen = new Set<string>()
  for (const path of paths) {
    if (
      !Array.isArray(path) ||
      !path.length ||
      path.some(
        (key) => typeof key !== 'string' || ['__proto__', 'prototype', 'constructor'].includes(key)
      )
    )
      throw new TypeError('Malformed isolation path')
    const key = JSON.stringify(path)
    if (seen.has(key)) throw new TypeError('Duplicate isolation path')
    seen.add(key)
    let value: unknown = root
    for (const part of path) {
      if (!value || typeof value !== 'object' || !Object.hasOwn(value, part))
        throw new TypeError('Malformed isolation path')
      value = (value as Record<string, unknown>)[part]
    }
    if (typeof value !== 'string') throw new TypeError('Malformed isolation path value')
    const decoded = loadedEncoder.decode(value, { allowFunctions: false, limits })
    if (!classifyExotic(decoded, loadedEncoder))
      throw new TypeError('Isolation path does not contain an escalatable value')
    const cloned = cloneAlongPath(root, path)
    cloned.setLeaf(decoded)
    root = cloned.root
  }
  assertFunctionFree(root)
  return root
}

/**
 * Decode an argument and materialize only explicitly listed callback handles.
 * @param wire Envelope containing the encoded argument and callback paths.
 * @param mode Optional custom codec for encoded values.
 * @param label Label used in decoding errors.
 * @param limits Optional decoder resource limits.
 * @param makeCallback Factory for a callback proxy given its identifier.
 * @returns A promise for the decoded argument with callback proxies.
 */
export const decodeCallbackArgument = async (
  wire: WireValue,
  mode: CodecMode | undefined,
  label: string,
  limits: IsolationDecodeLimits | undefined,
  makeCallback: (cbId: string) => (...args: unknown[]) => unknown
): Promise<unknown> => {
  let root = await decodeArgument(wire, mode, label, limits)
  const callbacks = wire.callbacks ?? []
  if (!Array.isArray(callbacks)) throw new TypeError('Malformed isolation callbacks')
  const seen = new Set<string>()
  for (const entry of callbacks) {
    if (
      !entry ||
      typeof entry.cbId !== 'string' ||
      !entry.cbId ||
      !Array.isArray(entry.path) ||
      entry.path.some(
        (key) => typeof key !== 'string' || ['__proto__', 'prototype', 'constructor'].includes(key)
      )
    )
      throw new TypeError('Malformed isolation callback path')
    const key = JSON.stringify(entry.path)
    if (seen.has(key)) throw new TypeError('Duplicate isolation callback path')
    seen.add(key)
    let handle: unknown = root
    for (const part of entry.path) {
      if (!handle || typeof handle !== 'object' || !Object.hasOwn(handle, part))
        throw new TypeError('Malformed isolation callback path')
      handle = (handle as Record<string, unknown>)[part]
    }
    if (
      !handle ||
      typeof handle !== 'object' ||
      (handle as { cbId?: unknown }).cbId !== entry.cbId ||
      Object.keys(handle).length !== 1
    )
      throw new TypeError('Malformed isolation callback handle')
    const callback = makeCallback(entry.cbId)
    if (!entry.path.length) root = callback
    else {
      const clone = cloneAlongPath(root, entry.path)
      clone.setLeaf(callback)
      root = clone.root
    }
  }
  return root
}

/** Register classes for `@nhtio/encoder`'s custom-encodable round-trip (sugar over `registerClass`,
 *  called lazily once the encoder is loaded). Throws `E_ISOLATION_ENCODER_REQUIRED` when classes are
 *  listed but the peer is not installed.
 * @param encodables Classes to register with the encoder.
 * @returns A promise that resolves after registration.
 */
export const registerEncodableClasses = async (
  encodables: ReadonlyArray<{ readonly name: string }>
): Promise<void> => {
  if (encodables.length === 0) return
  const encoder = await loadEncoder()
  if (!encoder) {
    throw new E_ISOLATION_ENCODER_REQUIRED(['encodables option'])
  }
  for (const ctor of encodables) {
    encoder.registerClass(ctor as never)
  }
}

// ── Error crossing (WireError) ───────────────────────────────────────────────────────────────────────

/**
 * Build a {@link WireError} from a thrown value. The baseline `message`/`name`/`stack` fields are
 * ALWAYS populated (never omitted regardless of encoder availability) — error-classification-by-
 * message-signature must keep working even when the encoder is unavailable or a decode later fails.
 * When `includeRich` is `true` (both sides advertised `encoderAvailable`), ALSO attempts to encode the
 * original error via `@nhtio/encoder` onto `nhtio` — best-effort: an encode failure silently omits
 * `nhtio` rather than failing the whole error-crossing.
 * @param err Thrown value to represent on the wire.
 * @param includeRich Whether to attempt encoding the original error.
 * @returns A promise for the wire error.
 */
export const toWireError = async (err: unknown, includeRich: boolean): Promise<WireError> => {
  const isErr = isError(err)
  const message = isErr ? err.message : typeof err === 'string' ? err : String(err)
  const name = isErr ? err.name : 'Error'
  const stack = isErr ? err.stack : undefined
  const wireError: WireError = { message, name, stack }
  if (includeRich && isErr) {
    const encoder = await loadEncoder()
    if (encoder) {
      try {
        wireError.nhtio = encoder.encode(err)
      } catch {
        // Best-effort rich path — the baseline fields already carry full message/name/stack fidelity.
      }
    }
  }
  return wireError
}

/**
 * Reconstruct an `Error` from a {@link WireError}, preferring the `nhtio`-encoded original when present
 * and decodable. Falls back silently to the baseline `name`/`message`/`stack` fields on ANY decode
 * failure (missing encoder, corrupt payload, version mismatch) — the baseline is always sufficient for
 * message-signature-based classification.
 * @param wireError Error fields received over the wire.
 * @param limits Optional decoder resource limits.
 * @returns A promise for the decoded or reconstructed error.
 */
export const fromWireError = async (
  wireError: WireError,
  limits?: IsolationDecodeLimits
): Promise<Error> => {
  if (wireError.nhtio) {
    const encoder = await loadEncoder()
    if (encoder) {
      try {
        const decoded = encoder.decode(wireError.nhtio, { allowFunctions: false, limits })
        if (isError(decoded)) return decoded
      } catch {
        // Fall through to the baseline reconstruction below.
      }
    }
  }
  const err = new Error(wireError.message)
  err.name = wireError.name
  if (wireError.stack) err.stack = wireError.stack
  return err
}
