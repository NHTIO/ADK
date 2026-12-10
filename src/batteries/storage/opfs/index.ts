/**
 * Browser-only Origin Private File System storage for spooled artifacts.
 *
 * @module @nhtio/adk/batteries/storage/opfs
 *
 * @remarks
 * Opt-in **browser-only** storage battery backed by the
 * [Origin Private File System](https://developer.mozilla.org/docs/Web/API/File_System_API/Origin_private_file_system)
 * (OPFS). Provides {@link OpfsSpoolReader} (a {@link @nhtio/adk!SpoolReader} over a `OpfsFileHandle`)
 * and {@link OpfsSpoolStore} (a `write(callId, bytes) → reader` persistence layer that wraps an
 * OPFS directory).
 *
 * The reader has two modes selected lazily on first method invocation based on the size of the
 * underlying file:
 *
 * - **Eager mode** — when `file.size` is below `streamThresholdBytes` (default 10 MiB), the
 *   reader calls `file.text()` once, splits the content on `\n`, and caches lines + byte count.
 *   All subsequent calls resolve from memory.
 * - **Streaming mode** — when `file.size` meets or exceeds the threshold, the reader streams the
 *   file once via `file.stream().getReader()` to build a line-offset index (`number[]` of byte
 *   offsets per line), then serves each `line(i)` request by slicing the underlying `Blob` —
 *   `Blob.slice(start, end).text()` decodes only the requested range, no head-of-file scan.
 *   Caps RAM at one index + one line buffer regardless of file size.
 *
 * The store auto-selects its write API by execution scope:
 *
 * - In **worker scopes** (`self instanceof WorkerGlobalScope`), it acquires a
 *   `FileSystemSyncAccessHandle` and writes synchronously. Sync handles are the only API
 *   available in workers and the fastest path for the spool-write hot path.
 * - On the **main thread**, it uses `OpfsFileHandle.createWritable()` and the async
 *   stream API. Sync access handles are not exposed on the main thread.
 *
 * This module assumes a browser-equivalent runtime — `navigator.storage`,
 * `OpfsFileHandle`, `TextEncoder`/`TextDecoder`, and `Blob` must all exist. It must not
 * be imported from Node code; do so and you will fail at resolve time when `navigator` is
 * referenced.
 *
 * @example
 * ```ts
 * import { OpfsSpoolStore } from '@nhtio/adk/batteries/storage/opfs'
 *
 * const store = new OpfsSpoolStore({ keyPrefix: 'agent-runs/' })
 * const reader = await store.write(callId, bytes)
 * const Ctor = tool.artifactConstructor?.() ?? SpooledArtifact
 * const artifact = new Ctor(reader)
 * ```
 */

import { isInstanceOf } from '@nhtio/adk/guards'
import type { ReaderDescriptor, SpoolReader, SpoolStore } from '@nhtio/adk/common'

/**
 * Resolver tag for the OPFS spool reader handle. The locator carries the OPFS file `name`; the live OPFS
 * root directory is re-injected by the consumer-registered resolver on decode (the name alone cannot
 * re-open the file).
 */
export const SPOOL_READER_TAG_OPFS = 'spool:opfs'

// The project's tsconfig limits `lib` to `ESNext`, so the DOM and File System Access types
// referenced below are not in scope by default — neither `tsc --noEmit` nor the downstream dts
// pipeline (api-extractor) can see them. Re-declare here the **minimum** surface this module
// touches via a local handle-shape interface. Public API uses `OpfsFileHandle` /
// `OpfsDirectoryHandle` instead of the DOM globals so the published `.d.ts` is self-contained
// and consumers do not have to chase the lib graph.

/**
 * Minimal subset of the
 * [File System Access](https://developer.mozilla.org/docs/Web/API/File_System_API)
 * `OpfsFileHandle` interface that this module touches at runtime. Structurally compatible
 * with the DOM-lib `OpfsFileHandle` — at call sites you pass real OPFS handles directly.
 */
export interface OpfsFileHandle {
  /** Discriminant: always `'file'`. */
  readonly kind: 'file'
  /** The entry's name. */
  readonly name: string
  /** Resolve a readable {@link OpfsFile} snapshot of the handle's contents. */
  getFile(): Promise<OpfsFile>
  /** Open a writable stream that replaces the file's contents. */
  createWritable(): Promise<OpfsWritableFileStream>
}

/**
 * Minimal subset of the
 * [File System Access](https://developer.mozilla.org/docs/Web/API/File_System_API)
 * `OpfsDirectoryHandle` interface that this module touches at runtime. Structurally
 * compatible with the DOM-lib `OpfsDirectoryHandle` — at call sites you pass real OPFS
 * handles directly.
 */
export interface OpfsDirectoryHandle {
  /** Discriminant: always `'directory'`. */
  readonly kind: 'directory'
  /** The directory's name. */
  readonly name: string
  /** Resolve a child file handle, optionally creating it. */
  getFileHandle(name: string, options?: { create?: boolean }): Promise<OpfsFileHandle>
  /** Resolve a child directory handle, optionally creating it. */
  getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<OpfsDirectoryHandle>
  /** Remove a child entry, optionally recursively. */
  removeEntry(name: string, options?: { recursive?: boolean }): Promise<void>
}

/**
 * Minimal subset of the DOM `FileSystemWritableFileStream` interface used by the OPFS battery's
 * main-thread write path.
 */
export interface OpfsWritableFileStream {
  /** Append/write a chunk to the stream. */
  write(data: Uint8Array | ArrayBufferView | ArrayBuffer | string): Promise<void>
  /** Flush and close the stream, committing the written contents. */
  close(): Promise<void>
}

/**
 * Minimal subset of the DOM `Blob` interface used by {@link OpfsSpoolReader} streaming-mode
 * random-access reads. Real OPFS handles return a `File` here; we narrow to the methods we
 * actually call.
 */
export interface OpfsBlob {
  /** Byte length of the blob. */
  readonly size: number
  /** Return a sub-range of the blob as a new blob. */
  slice(start?: number, end?: number, contentType?: string): OpfsBlob
  /** Read the blob's contents as text. */
  text(): Promise<string>
  /** Open a readable byte stream over the blob. */
  stream(): OpfsReadableStream
}

/**
 * Minimal subset of the DOM `File` interface used by {@link OpfsSpoolReader}.
 */
export interface OpfsFile extends OpfsBlob {
  /** The file's name. */
  readonly name: string
}

/**
 * Minimal subset of the DOM `ReadableStream<Uint8Array>` interface used by streaming-mode
 * index construction.
 */
export interface OpfsReadableStream {
  /** Acquire a reader over the stream. */
  getReader(): OpfsReadableStreamReader
}

/**
 * Minimal subset of the DOM `ReadableStreamDefaultReader<Uint8Array>` interface used by
 * streaming-mode index construction.
 */
export interface OpfsReadableStreamReader {
  /** Read the next chunk, or signal end-of-stream with `done: true`. */
  read(): Promise<{ done: false; value: Uint8Array } | { done: true; value: undefined }>
  /** Release the reader's lock on the stream. */
  releaseLock(): void
}

declare const navigator: {
  storage: { getDirectory(): Promise<OpfsDirectoryHandle> }
}
declare class TextEncoder {
  encode(input?: string): Uint8Array
}
declare const self: unknown
declare const WorkerGlobalScope: { new (): unknown } | undefined

interface FileSystemSyncAccessHandle {
  truncate(newSize: number): void
  write(buffer: Uint8Array | ArrayBuffer | ArrayBufferView, options?: { at?: number }): number
  flush(): void
  close(): void
}
interface OpfsFileHandleWithSyncAccess extends OpfsFileHandle {
  createSyncAccessHandle(): Promise<FileSystemSyncAccessHandle>
}

const DEFAULT_STREAM_THRESHOLD_BYTES = 10 * 1024 * 1024 // 10 MiB

const LF = 0x0a // '\n'

const isNonNegativeFiniteNumber = (n: unknown): n is number =>
  typeof n === 'number' && Number.isFinite(n) && n >= 0

/**
 * Constructor options for {@link OpfsSpoolReader}.
 */
export interface OpfsSpoolReaderOptions {
  /**
   * Byte-length threshold that switches between eager and streaming modes.
   *
   * @remarks
   * - Below the threshold → eager (whole-file in memory).
   * - At or above the threshold → streaming (line-offset index + per-line slice reads).
   *
   * Set to `0` to force streaming mode; set to `Number.POSITIVE_INFINITY` to force eager mode.
   *
   * @defaultValue `10 * 1024 * 1024` (10 MiB)
   */
  streamThresholdBytes?: number

  /**
   * The stable OPFS file name (key) this reader was opened from.
   *
   * @remarks
   * Optional. When supplied, the reader can emit a serialisable {@link @nhtio/adk!ReaderDescriptor} via
   * `describe()` so a {@link @nhtio/adk!SpooledArtifact} backed by it round-trips through
   * `encode()`/`decode()`. {@link OpfsSpoolStore} threads this in automatically; a reader constructed
   * from a bare file handle with no `name` is not describable (the opaque handle has no serialisable
   * locator) and the artifact cannot be encoded.
   */
  name?: string
}

interface EagerState {
  mode: 'eager'
  lines: string[]
  bytes: number
  content: string
}

interface StreamingState {
  mode: 'streaming'
  file: OpfsFile
  /**
   * Byte offsets where each line *starts*. Length equals lineCount + 1; the final entry equals
   * the total byte length. So `offsets[i + 1] - offsets[i]` is the byte length of line `i`
   * including any trailing `\n`.
   */
  offsets: number[]
  bytes: number
}

type ReaderState = EagerState | StreamingState

/**
 * Returns `true` when the current global scope is a Web Worker (`DedicatedWorkerGlobalScope`,
 * `SharedWorkerGlobalScope`, or `ServiceWorkerGlobalScope` all inherit from `WorkerGlobalScope`).
 *
 * @returns Whether synchronous OPFS access handles are available in this scope.
 * @remarks
 * The check is needed at runtime because `FileSystemSyncAccessHandle` is only exposed in worker
 * scopes — calling it from the main thread throws. We pick the write strategy based on the
 * answer here.
 *
 * @internal
 */
const isWorkerScope = (): boolean => {
  if (typeof WorkerGlobalScope === 'undefined') return false
  // eslint-disable-next-line adk/use-is-instance-of -- native built-in narrowing on `self`; no cross-realm risk
  return self instanceof WorkerGlobalScope
}

/**
 * Reads an OPFS-backed file as a {@link @nhtio/adk!SpoolReader}.
 *
 * @remarks
 * Constructor is **not** async — but the first method call awaits a private readiness promise
 * that fetches the underlying `File` (and in eager mode, its contents). Subsequent calls reuse
 * the cached state. This keeps construction call sites synchronous while still doing real I/O
 * lazily.
 *
 * All four `SpoolReader` methods on this reader return promises. The `SpoolReader` contract
 * supports both sync and async return; consumers of `SpooledArtifact` handle either.
 */
export class OpfsSpoolReader implements SpoolReader {
  readonly #handle: OpfsFileHandle
  readonly #threshold: number
  readonly #name: string | undefined
  #ready: Promise<ReaderState> | undefined

  constructor(handle: OpfsFileHandle, opts: OpfsSpoolReaderOptions = {}) {
    this.#handle = handle
    this.#name = opts.name
    const raw = opts.streamThresholdBytes ?? DEFAULT_STREAM_THRESHOLD_BYTES
    // Allow `Infinity` (forces eager) but reject anything non-finite-negative.
    if (typeof raw !== 'number' || Number.isNaN(raw) || raw < 0) {
      throw new TypeError(
        `OpfsSpoolReader: streamThresholdBytes must be a non-negative number or Infinity, got ${String(raw)}`
      )
    }
    this.#threshold = raw
  }

  /**
   * Returns `true` if `value` is an {@link OpfsSpoolReader} instance.
   *
   * @remarks
   * Uses {@link @nhtio/adk!isInstanceOf} for cross-realm safety.
   *
   * @param value - The value to test.
   * @returns `true` when `value` is an {@link OpfsSpoolReader} instance.
   */
  public static isOpfsSpoolReader(value: unknown): value is OpfsSpoolReader {
    return isInstanceOf(value, 'OpfsSpoolReader', OpfsSpoolReader)
  }

  /**
   * Read one zero-based line without its trailing newline.
   * @param index - Zero-based line number to retrieve.
   * @returns Decoded line, or undefined when the index is outside the file.
   */
  async line(index: number): Promise<string | undefined> {
    const state = await this.#load()
    if (state.mode === 'eager') return state.lines[index]
    if (index < 0 || index >= state.offsets.length - 1) return undefined
    return this.#readRange(state.file, state.offsets[index], state.offsets[index + 1])
  }

  /**
   * Get the underlying file's byte length.
   * @returns Number of bytes in the stored file.
   */
  async byteLength(): Promise<number> {
    const state = await this.#load()
    return state.bytes
  }

  /**
   * Count lines using the reader's cached content or offset index.
   * @returns Number of lines, following `split('\\n')` semantics.
   */
  async lineCount(): Promise<number> {
    const state = await this.#load()
    return state.mode === 'eager' ? state.lines.length : state.offsets.length - 1
  }

  /**
   * Returns the full underlying content as a single decoded string, byte-faithful to the source.
   *
   * @remarks
   * In **eager mode** the content is already cached at first-call load and this method is
   * effectively a property access. In **streaming mode** there is no cache: the file is re-read
   * (as a single `File.text()` call) on every invocation. Use `SpooledArtifact.asString()`
   * judiciously on large streaming-mode artifacts.
   * @returns Complete decoded file contents.
   */
  async readAll(): Promise<string> {
    const state = await this.#load()
    if (state.mode === 'eager') return state.content
    return state.file.text()
  }

  /**
   * Describe this reader with a serializable locator when it has a stable file name.
   * @returns OPFS reader descriptor, or undefined when the reader has no stable name.
   */
  describe(): ReaderDescriptor | undefined {
    // Describable only when the store threaded the stable file name through. A reader built from a bare
    // opaque handle has no serialisable locator → undefined → encoding the artifact throws
    // E_READER_NOT_DESCRIBABLE. The live OPFS root is re-injected by the registered resolver on decode.
    if (typeof this.#name !== 'string') return undefined
    return {
      tag: SPOOL_READER_TAG_OPFS,
      locator: { name: this.#name, streamThresholdBytes: this.#threshold },
    }
  }

  /**
   * Lazily initialise the reader's mode-specific state. Called by every public method; the
   * promise is cached so the work runs at most once.
   * @returns The shared promise for this reader's initialized state.
   */
  #load(): Promise<ReaderState> {
    if (!this.#ready) this.#ready = this.#init()
    return this.#ready
  }

  async #init(): Promise<ReaderState> {
    const file = await this.#handle.getFile()
    const bytes = file.size
    if (!isNonNegativeFiniteNumber(bytes)) {
      throw new Error(`OpfsSpoolReader: file handle returned a non-finite size (${String(bytes)})`)
    }
    if (bytes < this.#threshold) {
      // Eager — pull the whole thing into memory.
      const content = await file.text()
      const lines = content === '' ? [] : content.split('\n')
      return { mode: 'eager', lines, bytes, content }
    }
    // Streaming — build a line-offset index by scanning bytes once.
    return this.#buildStreamingIndex(file, bytes)
  }

  /**
   * Scan the file once and index byte offsets for each line.
   * @param file - OPFS snapshot whose bytes are indexed.
   * @param bytes - Known byte length used in the resulting reader state.
   * @returns Streaming state with line offsets and the original file snapshot.
   */
  async #buildStreamingIndex(file: OpfsFile, bytes: number): Promise<StreamingState> {
    // Edge case first — an empty file is one offset (the EOF), zero lines.
    if (bytes === 0) return { mode: 'streaming', file, offsets: [0], bytes }

    // offsets[i] is the byte position where line `i` starts. offsets[lineCount] is one-past-end.
    // For "a\nb\nc" → offsets=[0, 2, 4, 5] (3 lines).
    // For "a\nb\n"  → offsets=[0, 2, 4, 4] (3 lines, last is the trailing empty line). This
    // mirrors `String.prototype.split('\n')` semantics so streaming and eager agree.
    const offsets: number[] = [0]
    let position = 0
    let lastByte = -1
    const reader = file.stream().getReader()
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        for (const byte of value) {
          position++
          if (byte === LF) offsets.push(position)
          lastByte = byte
        }
      }
    } finally {
      reader.releaseLock()
    }
    // If the file ends on a newline, the byte after the LF is the start of an empty trailing
    // line — record it. If it doesn't, the final line's end is the EOF and we need to push
    // it so line(N-1) can read up to bytes.
    if (lastByte === LF) offsets.push(position)
    else if (offsets[offsets.length - 1] !== position) offsets.push(position)
    return { mode: 'streaming', file, offsets, bytes }
  }

  /**
   * Slices the byte range `[start, end)` from the backing file and returns it as a UTF-8
   * string, stripping a trailing `\n` if present.
   *
   * @param file - OPFS snapshot to slice.
   * @param start - Inclusive byte offset at which the line begins.
   * @param end - Exclusive byte offset at which the line ends.
   * @returns UTF-8 decoded line with one trailing newline removed.
   * @remarks
   * `Blob.slice` is O(1) metadata; `Blob.text()` only decodes the slice. The line-offset index
   * brackets each line *with* its trailing LF (so `offsets[i+1]` points at the start of the
   * next line) and the `SpoolReader` contract returns lines *without* their trailing newline,
   * so we strip a single trailing LF if present.
   */
  async #readRange(file: OpfsFile, start: number, end: number): Promise<string> {
    if (start === end) return ''
    const slice = file.slice(start, end)
    const text = await slice.text()
    if (text.length > 0 && text.charCodeAt(text.length - 1) === LF) {
      return text.slice(0, -1)
    }
    return text
  }
}

/**
 * Constructor options for {@link OpfsSpoolStore}.
 */
export interface OpfsSpoolStoreOptions {
  /**
   * Optional thunk that resolves the {@link OpfsDirectoryHandle} used as the store root.
   *
   * @remarks
   * When omitted, the store resolves the root via `navigator.storage.getDirectory()` on its
   * first filesystem call. Override for tests (to point at a per-suite subdirectory) or to
   * scope the store to a nested directory inside OPFS.
   *
   * The thunk is invoked at most once per store; the returned handle is memoised.
   */
  directory?: () => Promise<OpfsDirectoryHandle>

  /**
   * Optional filename prefix prepended to every `callId`.
   *
   * @remarks
   * Prefix is a **filename prefix**, not a subdirectory — `keyPrefix: 'agent-runs/'` produces
   * a file literally named `agent-runs/<callId>` at the root, not a nested directory. (OPFS
   * filenames may not contain `/`, so use a non-`/` separator like `-` if you want a flat
   * namespace.) This mirrors the `keyPrefix` semantics in the flydrive and in-memory batteries.
   *
   * @defaultValue `""`
   */
  keyPrefix?: string

  /**
   * Default `streamThresholdBytes` for readers produced by `write()` and `read()`. Individual
   * calls may override via their own `opts` argument.
   *
   * @defaultValue `10 * 1024 * 1024` (10 MiB)
   */
  streamThresholdBytes?: number
}

/**
 * "Give bytes, get a reader" persistence layer over an OPFS directory.
 *
 * @remarks
 * `write(callId, bytes)` resolves the root directory (lazily, on first call), opens or creates
 * the file named `keyPrefix + callId`, then writes via the API matching the current scope:
 * a `FileSystemSyncAccessHandle` in worker scopes, `OpfsFileHandle.createWritable()` on
 * the main thread. A fresh {@link OpfsSpoolReader} pointed at the same file is returned.
 *
 * `read(callId)` returns a reader without re-writing; `delete(callId)` removes the entry.
 *
 * The store is otherwise stateless — it owns no in-memory cache of writes. Multiple
 * `OpfsSpoolStore` instances sharing the same root directory and key prefix see the same data.
 *
 * @example
 * ```ts
 * import { OpfsSpoolStore } from '@nhtio/adk/batteries/storage/opfs'
 *
 * const store = new OpfsSpoolStore({ keyPrefix: 'agent-runs/' })
 *
 * const bytes = await tool.executor(ctx)(args)
 * const reader = await store.write(callId, bytes)
 * const Ctor = tool.artifactConstructor?.() ?? SpooledArtifact
 * const artifact = new Ctor(reader)
 * ```
 */
export class OpfsSpoolStore implements SpoolStore {
  readonly #resolveRoot: () => Promise<OpfsDirectoryHandle>
  readonly #prefix: string
  readonly #defaultThreshold: number
  #root: OpfsDirectoryHandle | undefined

  constructor(opts: OpfsSpoolStoreOptions = {}) {
    this.#resolveRoot = opts.directory ?? (() => navigator.storage.getDirectory())
    this.#prefix = opts.keyPrefix ?? ''
    // Fail fast on a path separator in the prefix. keyPrefix is a FILENAME prefix (it becomes
    // `keyPrefix + callId` as ONE OPFS file name), and OPFS file names may not contain '/' or '\' —
    // getFileHandle would otherwise throw "Name is not allowed" on EVERY spooled write at runtime,
    // a silent footgun (e.g. `keyPrefix: 'agent-spool/'` expecting a subdirectory). Reject it here
    // with an actionable message instead. Use a flat prefix like 'agent-spool-' for namespacing.
    if (this.#prefix.includes('/') || this.#prefix.includes('\\')) {
      throw new RangeError(
        `OpfsSpoolStore keyPrefix is a filename prefix, not a subdirectory, and must not contain '/' or '\\': received ${JSON.stringify(
          this.#prefix
        )}. Use a flat prefix such as '${this.#prefix.replace(/[/\\]+/g, '-')}'.`
      )
    }
    this.#defaultThreshold = opts.streamThresholdBytes ?? DEFAULT_STREAM_THRESHOLD_BYTES
  }

  /**
   * Returns `true` if `value` is an {@link OpfsSpoolStore} instance.
   *
   * @remarks
   * Uses {@link @nhtio/adk!isInstanceOf} for cross-realm safety.
   *
   * @param value - The value to test.
   * @returns `true` when `value` is an {@link OpfsSpoolStore} instance.
   */
  public static isOpfsSpoolStore(value: unknown): value is OpfsSpoolStore {
    return isInstanceOf(value, 'OpfsSpoolStore', OpfsSpoolStore)
  }

  /**
   * Persists `bytes` under `callId` and returns a reader bound to the stored key.
   *
   * @remarks
   * `string` input is encoded as UTF-8; `Uint8Array` is stored byte-faithfully;
   * `ReadableStream<Uint8Array>` is written incrementally — the stream is consumed chunk-by-chunk
   * straight to OPFS without first materializing the whole payload in memory, which is the point
   * of accepting a stream for a durable store.
   *
   * @param callId - Identifier used to retrieve the bytes via {@link OpfsSpoolStore.read}.
   * @param bytes - The bytes to store, as a `string`, `Uint8Array`, or `ReadableStream<Uint8Array>`.
   * @param opts - Per-call override for `streamThresholdBytes`.
   * @returns An {@link OpfsSpoolReader} over the stored bytes.
   */
  async write(
    callId: string,
    bytes: string | Uint8Array | ReadableStream<Uint8Array>,
    opts?: OpfsSpoolReaderOptions
  ): Promise<OpfsSpoolReader> {
    const name = this.#keyFor(callId)
    const root = await this.#getRoot()
    const handle = await root.getFileHandle(name, { create: true })
    if (isInstanceOf(bytes, 'ReadableStream', ReadableStream)) {
      if (isWorkerScope()) {
        await this.#writeStreamViaSyncHandle(handle, bytes)
      } else {
        await this.#writeStreamViaWritable(handle, bytes)
      }
    } else {
      const payload = typeof bytes === 'string' ? new TextEncoder().encode(bytes) : bytes
      if (isWorkerScope()) {
        await this.#writeViaSyncHandle(handle, payload)
      } else {
        await this.#writeViaWritable(handle, payload)
      }
    }
    return new OpfsSpoolReader(handle, {
      name,
      streamThresholdBytes: opts?.streamThresholdBytes ?? this.#defaultThreshold,
    })
  }

  /**
   * Returns a reader over the bytes previously written under `callId`.
   *
   * @remarks
   * Returns `undefined` if the file does not exist.
   *
   * @param callId - Identifier supplied to a prior {@link OpfsSpoolStore.write} call.
   * @param opts - Per-call override for `streamThresholdBytes`.
   * @returns An {@link OpfsSpoolReader}, or `undefined` if the key is missing.
   */
  async read(callId: string, opts?: OpfsSpoolReaderOptions): Promise<OpfsSpoolReader | undefined> {
    const name = this.#keyFor(callId)
    const root = await this.#getRoot()
    let handle: OpfsFileHandle
    try {
      handle = await root.getFileHandle(name)
    } catch (err) {
      if (this.#isNotFoundError(err)) return undefined
      throw err
    }
    return new OpfsSpoolReader(handle, {
      name,
      streamThresholdBytes: opts?.streamThresholdBytes ?? this.#defaultThreshold,
    })
  }

  /**
   * Removes the entry under `callId`.
   *
   * @param callId - Identifier whose entry should be removed.
   * @returns `true` if the entry existed and was removed; `false` if it didn't exist.
   */
  async delete(callId: string): Promise<boolean> {
    const name = this.#keyFor(callId)
    const root = await this.#getRoot()
    try {
      await root.removeEntry(name)
      return true
    } catch (err) {
      if (this.#isNotFoundError(err)) return false
      throw err
    }
  }

  /**
   * Returns `true` if a file is present under `callId`.
   *
   * @param callId - Identifier to test.
   * @returns `true` when the file exists, `false` otherwise.
   */
  async has(callId: string): Promise<boolean> {
    const name = this.#keyFor(callId)
    const root = await this.#getRoot()
    try {
      await root.getFileHandle(name)
      return true
    } catch (err) {
      if (this.#isNotFoundError(err)) return false
      throw err
    }
  }

  /**
   * Returns the full filename for a given `callId` (i.e. `keyPrefix + callId`).
   *
   * @param callId - Spool identifier to combine with this store's filename prefix.
   * @returns OPFS filename used to locate this spool entry.
   * @remarks
   * Useful for tests or for callers that want to interact with the underlying OPFS directory
   * directly.
   */
  keyFor(callId: string): string {
    return this.#keyFor(callId)
  }

  #keyFor(callId: string): string {
    return this.#prefix + callId
  }

  async #getRoot(): Promise<OpfsDirectoryHandle> {
    if (!this.#root) this.#root = await this.#resolveRoot()
    return this.#root
  }

  async #writeViaSyncHandle(handle: OpfsFileHandle, payload: Uint8Array): Promise<void> {
    const sync = await (handle as OpfsFileHandleWithSyncAccess).createSyncAccessHandle()
    try {
      sync.truncate(0)
      sync.write(payload, { at: 0 })
      sync.flush()
    } finally {
      sync.close()
    }
  }

  async #writeViaWritable(handle: OpfsFileHandle, payload: Uint8Array): Promise<void> {
    const writable = await handle.createWritable()
    try {
      await writable.write(payload)
    } finally {
      await writable.close()
    }
  }

  async #writeStreamViaWritable(
    handle: OpfsFileHandle,
    stream: ReadableStream<Uint8Array>
  ): Promise<void> {
    const writable = await handle.createWritable()
    try {
      const reader = stream.getReader()
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          if (value) await writable.write(value)
        }
      } finally {
        reader.releaseLock()
      }
    } finally {
      await writable.close()
    }
  }

  async #writeStreamViaSyncHandle(
    handle: OpfsFileHandle,
    stream: ReadableStream<Uint8Array>
  ): Promise<void> {
    const sync = await (handle as OpfsFileHandleWithSyncAccess).createSyncAccessHandle()
    try {
      sync.truncate(0)
      let at = 0
      const reader = stream.getReader()
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          if (value && value.byteLength > 0) {
            sync.write(value, { at })
            at += value.byteLength
          }
        }
      } finally {
        reader.releaseLock()
      }
      sync.flush()
    } finally {
      sync.close()
    }
  }

  #isNotFoundError(err: unknown): boolean {
    if (err === null || typeof err !== 'object') return false
    const name = (err as { name?: unknown }).name
    return name === 'NotFoundError'
  }
}
