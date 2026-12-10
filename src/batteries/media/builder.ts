/**
 * The chainable, thenable media builder — the implementor-facing front-end that compiles to
 * the same {@link MediaPlan} as the pipe string and JSON ops.
 *
 * @remarks
 * Internal sibling of the `@nhtio/adk/batteries/media` entry. The knex lessons applied:
 * `mp(input)` opens a fresh immutable builder; every verb returns a new builder; awaiting the
 * builder executes the chain (no `.execute()`). Domain verbs hang off typed namespaces
 * (`.sheet`, `.slides`, `.image`, `.audio`); shared transforms live on the root.
 *
 * Each verb method appends an op and revalidates lazily — the full plan validates (verb table,
 * arg schemas, engine narrowing) when the chain executes, so building is cheap and the same
 * validator serves all three front-ends.
 */

import { toPipe } from './plan'
import type { ImageAnnotation } from './contracts'
import type { PlanResult, StepPayload } from './runtime'
import type { MediaPlan, MediaOp, MediaArgValue, MediaArgJson, MediaRef } from './plan'

/** The function a builder calls to execute its accumulated ops. Bound by the pipeline. */
export type ChainExecutor = (ops: MediaOp[]) => Promise<PlanResult>

/** Options accepted by image resize. */
export interface ResizeOptions {
  /** Target width in pixels. */
  width?: number
  /** Target height in pixels. */
  height?: number
  /** Resize fit mode (default cover). */
  fit?: 'cover' | 'contain' | 'fill' | 'inside' | 'outside'
}

/** A cell update for `sheet.updateCells`. */
export interface CellUpdate {
  /** A1-notation address, e.g. `B2`. Alternative to row/col. */
  address?: string
  /** One-based row index. Pair with `col`. */
  row?: number
  /** One-based column index, or a column letter. Pair with `row`. */
  col?: number | string
  /** The value to set. A leading `=` writes a formula. */
  value: string | number | boolean | null
}

const refOf = (other: MediaChainRef): MediaRef =>
  typeof other === 'string' ? { kind: 'id', id: other } : { kind: 'id', id: other.mediaId }

/** How other media are referenced from builder verbs: an id string or `{ mediaId }`. */
export type MediaChainRef = string | { mediaId: string }

/**
 * The chainable builder. Immutable — every verb returns a new instance sharing the executor.
 * Thenable — `await` runs the chain and resolves to the terminal step's natural type.
 */
export class MediaChain implements PromiseLike<unknown> {
  readonly #ops: MediaOp[]
  readonly #exec: ChainExecutor

  constructor(exec: ChainExecutor, ops: MediaOp[] = []) {
    this.#exec = exec
    this.#ops = ops
  }

  #with(verb: string, args: Record<string, MediaArgValue>): MediaChain {
    return new MediaChain(this.#exec, [...this.#ops, { verb, args }])
  }

  // ── root transforms ─────────────────────────────────────────────────────────

  /**
   * Convert to another format (requires a convert engine).
   *
   * @param to - Target format token.
   * @returns A new chain with the conversion appended.
   */
  convert(to: string): MediaChain {
    return this.#with('convert', { to })
  }

  /**
   * Keep only the listed 1-based pages.
   *
   * @param options - Page selection options.
   * @param options.pages - Page indices to retain.
   * @returns A new chain with the selection appended.
   */
  select(options: { pages: number[] }): MediaChain {
    return this.#with('select', { pages: options.pages })
  }

  /**
   * Split by page (optionally grouped `[[start,end], …]`). Terminal: resolves to media list.
   *
   * @param options - Split configuration.
   * @param options.by - Unit to split by.
   * @param options.ranges - Optional inclusive page ranges to group.
   * @returns A new chain with the split appended.
   */
  split(options: { by?: 'page' | 'section'; ranges?: number[][] } = {}): MediaChain {
    const args: Record<string, MediaArgValue> = {}
    if (options.by) args.by = options.by
    if (options.ranges) args.ranges = options.ranges as MediaArgJson
    return this.#with('split', args)
  }

  /**
   * Merge other media into this one, in order.
   *
   * @param others - References to media to append.
   * @returns A new chain with the merge appended.
   */
  merge(...others: MediaChainRef[]): MediaChain {
    return this.#with('merge', { with: others.map(refOf) })
  }

  /**
   * Reorder pages by 1-based index.
   *
   * @param order - Desired order of page indices.
   * @returns A new chain with the reorder appended.
   */
  reorder(order: number[]): MediaChain {
    return this.#with('reorder', { order })
  }

  /**
   * Redact matching text (literals or RegExp).
   *
   * @param options - Redaction configuration.
   * @param options.match - Literal strings or regular expressions to redact.
   * @param options.replace - Optional replacement for matches.
   * @returns A new chain with the redaction appended.
   */
  redact(options: {
    match: Array<string | RegExp> | string | RegExp
    replace?: string
  }): MediaChain {
    const list = Array.isArray(options.match) ? options.match : [options.match]
    const match = list.map((m) =>
      typeof m === 'string' ? m : { source: m.source, flags: Array.from(m.flags).sort().join('') }
    )
    const args: Record<string, MediaArgValue> = { match }
    if (options.replace !== undefined) args.replace = options.replace
    return this.#with('redact', args)
  }

  /**
   * Remove potentially unsafe embedded content.
   *
   * @returns A new chain with sanitization appended.
   */
  sanitize(): MediaChain {
    return this.#with('sanitize', {})
  }

  /**
   * Normalize structure/encoding.
   *
   * @returns A new chain with normalization appended.
   */
  normalize(): MediaChain {
    return this.#with('normalize', {})
  }

  /**
   * Replace the first occurrence of anchor text.
   *
   * @param anchor - Text to locate.
   * @param replace - Replacement text.
   * @returns A new chain with the text update appended.
   */
  updateText(anchor: string, replace: string): MediaChain {
    return this.#with('update_text', { anchor, replace })
  }

  /**
   * Compare against another media. Terminal: resolves to a structured diff.
   *
   * @param other - Reference to the comparison media.
   * @returns A new chain with the diff appended.
   */
  diff(other: MediaChainRef): MediaChain {
    return this.#with('diff', { with: refOf(other) })
  }

  /**
   * Apply a unified-diff patch.
   *
   * @param patch - Patch text to apply.
   * @param options - Optional workspace inputs.
   * @param options.with - Media references used as additional workspace files.
   * @returns A new chain with the patch appended.
   */
  applyPatch(patch: string, options: { with?: MediaChainRef[] } = {}): MediaChain {
    const args: Record<string, MediaArgValue> = { patch }
    if (options.with) args.with = options.with.map(refOf)
    return this.#with('apply_patch', args)
  }

  /**
   * Extract text (routes by format; OCR engine used when needed). Terminal: resolves to text.
   *
   * @param options - Text extraction and OCR settings.
   * @param options.ocr - OCR mode for the input.
   * @param options.ocrOut - Requested OCR output format.
   * @param options.lang - Recognition language hints.
   * @returns A new chain with text extraction appended.
   */
  extractText(
    options: {
      ocr?: 'off' | 'auto' | 'force'
      ocrOut?: 'txt' | 'hocr' | 'json'
      lang?: string[]
    } = {}
  ): MediaChain {
    const args: Record<string, MediaArgValue> = {}
    if (options.ocr) args.ocr = options.ocr
    if (options.ocrOut) args.ocr_out = options.ocrOut
    if (options.lang) args.lang = options.lang
    return this.#with('extract.text', args)
  }

  /**
   * Extract metadata. Terminal: resolves to a metadata object.
   *
   * @returns A new chain with metadata extraction appended.
   */
  extractMetadata(): MediaChain {
    return this.#with('extract.metadata', {})
  }

  /**
   * Extract embedded assets. Terminal: resolves to a media list.
   *
   * @param options - Asset extraction settings.
   * @param options.types - Asset categories to extract.
   * @returns A new chain with asset extraction appended.
   */
  extractAssets(
    options: { types?: Array<'image' | 'font' | 'attachment' | 'all'> } = {}
  ): MediaChain {
    const args: Record<string, MediaArgValue> = {}
    if (options.types) args.types = options.types
    return this.#with('extract.assets', args)
  }

  /**
   * Chunk extracted text. Terminal: resolves to a chunk array.
   *
   * @param options - Chunking configuration.
   * @param options.strategy - Boundary strategy for chunks.
   * @param options.size - Target size for fixed chunks.
   * @param options.overlap - Character overlap between chunks.
   * @returns A new chain with chunking appended.
   */
  chunk(
    options: { strategy?: 'sentence' | 'paragraph' | 'fixed'; size?: number; overlap?: number } = {}
  ): MediaChain {
    const args: Record<string, MediaArgValue> = {}
    if (options.strategy) args.by = options.strategy
    if (options.size !== undefined) args.size = options.size
    if (options.overlap !== undefined) args.overlap = options.overlap
    return this.#with('chunk', args)
  }

  // ── domain namespaces ───────────────────────────────────────────────────────

  /**
   * Spreadsheet mutations.
   *
   * @returns A namespace bound to this chain.
   */
  get sheet(): SheetNamespace {
    return new SheetNamespace(this)
  }

  /**
   * Presentation mutations.
   *
   * @returns A namespace bound to this chain.
   */
  get slides(): SlidesNamespace {
    return new SlidesNamespace(this)
  }

  /**
   * Image transforms.
   *
   * @returns A namespace bound to this chain.
   */
  get image(): ImageNamespace {
    return new ImageNamespace(this)
  }

  /**
   * Audio operations.
   *
   * @returns A namespace bound to this chain.
   */
  get audio(): AudioNamespace {
    return new AudioNamespace(this)
  }

  // ── serialization + execution ───────────────────────────────────────────────

  /**
   * The accumulated ops (a copy).
   *
   * @returns A copy of the chain's operation list.
   */
  toOps(): MediaOp[] {
    return this.#ops.map((op) => ({ verb: op.verb, args: { ...op.args } }))
  }

  /**
   * The canonical pipe form of the accumulated chain.
   *
   * @returns The serialized pipe expression.
   */
  toPipe(): string {
    const plan: MediaPlan = { steps: this.#ops.map((op) => ({ verb: op.verb, args: op.args })) }
    return toPipe(plan)
  }

  /**
   * Internal — used by namespaces to append.
   *
   * @param verb - Canonical operation name.
   * @param args - Operation arguments.
   * @returns A new chain containing the appended operation.
   */
  withOp(verb: string, args: Record<string, MediaArgValue>): MediaChain {
    return this.#with(verb, args)
  }

  /**
   * Thenable: awaiting the chain executes it.
   *
   * @param onfulfilled - Callback receiving the unwrapped result.
   * @param onrejected - Callback receiving an execution failure.
   * @returns A promise-like value resolving to the callback result.
   */
  then<TResult1 = unknown, TResult2 = never>(
    onfulfilled?: ((value: unknown) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
  ): PromiseLike<TResult1 | TResult2> {
    return this.#exec(this.toOps()).then(unwrapResult).then(onfulfilled, onrejected)
  }

  /**
   * Execute and return the raw {@link PlanResult} (no unwrapping).
   *
   * @returns The raw result of executing the accumulated operations.
   */
  async run(): Promise<PlanResult> {
    return this.#exec(this.toOps())
  }
}

/**
 * Resolve a plan result to its natural awaited type.
 *
 * @param result - Raw pipeline execution result.
 * @returns Its media payload, payload list, or data value.
 */
const unwrapResult = (result: PlanResult): unknown => {
  if (result.kind === 'media') return result.payload
  if (result.kind === 'media-list') return result.payloads
  return result.data
}

/** `sheet.*` verbs, mirrored from the verb table. */
export class SheetNamespace {
  readonly #chain: MediaChain
  constructor(chain: MediaChain) {
    this.#chain = chain
  }
  /**
   * Insert rows.
   *
   * @param rows - Row values to insert.
   * @param options - Target worksheet and insertion position.
   * @param options.sheet - Worksheet name or 1-based index.
   * @param options.before - Insert before this 1-based row.
   * @param options.after - Insert after this 1-based row.
   * @returns A new chain with the row insertion appended.
   */
  addRows(
    rows: Array<Array<string | number | boolean | null>>,
    options: { sheet?: string | number; before?: number; after?: number } = {}
  ): MediaChain {
    return this.#chain.withOp(
      'sheet.add_rows',
      compact({
        rows: rows as MediaArgJson,
        ...targetArgs(options),
        before: options.before,
        after: options.after,
      })
    )
  }
  /**
   * Insert columns.
   *
   * @param options - Target worksheet and column definitions.
   * @param options.sheet - Worksheet name or 1-based index.
   * @param options.headers - Headers for new columns.
   * @param options.columns - Column descriptors including optional values.
   * @param options.before - Insert before this 1-based column.
   * @param options.after - Insert after this 1-based column.
   * @returns A new chain with the column insertion appended.
   */
  addColumns(options: {
    sheet?: string | number
    headers?: string[]
    columns?: Array<{ header: string; values?: Array<string | number | boolean | null> }>
    before?: number
    after?: number
  }): MediaChain {
    return this.#chain.withOp(
      'sheet.add_columns',
      compact({
        ...targetArgs(options),
        headers: options.headers,
        columns: options.columns as MediaArgJson,
        before: options.before,
        after: options.after,
      })
    )
  }
  /**
   * Update cells.
   *
   * @param updates - Cell addresses and values to write.
   * @param options - Target worksheet options.
   * @param options.sheet - Worksheet name or 1-based index.
   * @returns A new chain with the cell updates appended.
   */
  updateCells(updates: CellUpdate[], options: { sheet?: string | number } = {}): MediaChain {
    return this.#chain.withOp(
      'sheet.update_cells',
      compact({ updates: updates as unknown as MediaArgJson, ...targetArgs(options) })
    )
  }
  /**
   * Delete rows by 1-based index.
   *
   * @param rows - Row indices to delete.
   * @param options - Target worksheet options.
   * @param options.sheet - Worksheet name or 1-based index.
   * @returns A new chain with the row deletion appended.
   */
  deleteRows(rows: number[], options: { sheet?: string | number } = {}): MediaChain {
    return this.#chain.withOp('sheet.delete_rows', compact({ rows, ...targetArgs(options) }))
  }
  /**
   * Delete columns by 1-based index.
   *
   * @param columns - Column indices to delete.
   * @param options - Target worksheet options.
   * @param options.sheet - Worksheet name or 1-based index.
   * @returns A new chain with the column deletion appended.
   */
  deleteColumns(columns: number[], options: { sheet?: string | number } = {}): MediaChain {
    return this.#chain.withOp('sheet.delete_columns', compact({ columns, ...targetArgs(options) }))
  }
  /**
   * Rename a worksheet (name-targeted).
   *
   * @param sheet - Current worksheet name.
   * @param to - New worksheet name.
   * @returns A new chain with the rename appended.
   */
  renameSheet(sheet: string, to: string): MediaChain {
    return this.#chain.withOp('sheet.rename_sheet', { sheet, to })
  }
  /**
   * Add a worksheet.
   *
   * @param name - Name of the new worksheet.
   * @param options - Worksheet insertion options.
   * @param options.at - Optional 1-based insertion position.
   * @returns A new chain with the sheet addition appended.
   */
  addSheet(name: string, options: { at?: number } = {}): MediaChain {
    return this.#chain.withOp('sheet.add_sheet', compact({ name, at: options.at }))
  }
  /**
   * Remove a worksheet (name-targeted).
   *
   * @param sheet - Name of the worksheet to remove.
   * @returns A new chain with the sheet removal appended.
   */
  removeSheet(sheet: string): MediaChain {
    return this.#chain.withOp('sheet.remove_sheet', { sheet })
  }
  /**
   * Reorder worksheets by names and/or 1-based indices.
   *
   * @param order - Desired order of all worksheets.
   * @returns A new chain with the sheet reorder appended.
   */
  reorderSheets(order: Array<string | number>): MediaChain {
    return this.#chain.withOp('sheet.reorder_sheets', { order: order as MediaArgJson })
  }
  /**
   * Table transforms by header name.
   *
   * @param options - Target worksheet and table transformations.
   * @param options.sheet - Worksheet name or 1-based index.
   * @param options.headerRow - 1-based row containing column headers.
   * @param options.select - Headers to retain.
   * @param options.drop - Headers to remove.
   * @param options.rename - Header names to replace.
   * @returns A new chain with the table transformation appended.
   */
  transformTable(options: {
    sheet?: string | number
    headerRow?: number
    select?: string[]
    drop?: string[]
    rename?: Array<{ from: string; to: string }>
  }): MediaChain {
    return this.#chain.withOp(
      'sheet.transform_table',
      compact({
        ...targetArgs(options),
        header_row: options.headerRow,
        select: options.select,
        drop: options.drop,
        rename: options.rename as MediaArgJson,
      })
    )
  }
}

/** `slides.*` verbs. */
export class SlidesNamespace {
  readonly #chain: MediaChain
  constructor(chain: MediaChain) {
    this.#chain = chain
  }
  /**
   * Add a slide.
   *
   * @param options - New slide settings.
   * @param options.at - Optional 1-based insertion position.
   * @param options.title - Optional slide title.
   * @param options.layout - Requested layout name.
   * @returns A new chain with the slide addition appended.
   */
  add(options: { at?: number; title?: string; layout?: string } = {}): MediaChain {
    return this.#chain.withOp(
      'slides.add',
      compact({ at: options.at, title: options.title, layout: options.layout })
    )
  }
  /**
   * Update text on a slide.
   *
   * @param text - Replacement text.
   * @param options - Target slide and placeholder settings.
   * @param options.slide - Slide title or 1-based index.
   * @param options.placeholder - Placeholder name to update.
   * @returns A new chain with the slide text update appended.
   */
  updateText(
    text: string,
    options: { slide?: string | number; placeholder?: string } = {}
  ): MediaChain {
    return this.#chain.withOp(
      'slides.update_text',
      compact({ text, slide: slideArg(options.slide), placeholder: options.placeholder })
    )
  }
  /**
   * Update table cells on a slide.
   *
   * @param updates - Table cell coordinates and replacement values.
   * @param options - Target slide settings.
   * @param options.slide - Slide title or 1-based index.
   * @returns A new chain with the table update appended.
   */
  updateTable(
    updates: Array<{ row: number; col: number; value: string }>,
    options: { slide?: string | number } = {}
  ): MediaChain {
    return this.#chain.withOp(
      'slides.update_table',
      compact({ updates: updates as unknown as MediaArgJson, slide: slideArg(options.slide) })
    )
  }
  /**
   * Replace an image on a slide with another media.
   *
   * @param withMedia - Reference to the replacement image.
   * @param options - Target slide and placeholder settings.
   * @param options.slide - Slide title or 1-based index.
   * @param options.placeholder - Placeholder name to update.
   * @returns A new chain with the image replacement appended.
   */
  updateImage(
    withMedia: MediaChainRef,
    options: { slide?: string | number; placeholder?: string } = {}
  ): MediaChain {
    return this.#chain.withOp(
      'slides.update_image',
      compact({
        with: refOf(withMedia),
        slide: slideArg(options.slide),
        placeholder: options.placeholder,
      })
    )
  }
  /**
   * Update chart data on a slide.
   *
   * @param data - Replacement chart data rows.
   * @param options - Target slide settings.
   * @param options.slide - Slide title or 1-based index.
   * @returns A new chain with the chart update appended.
   */
  updateChart(data: unknown[][], options: { slide?: string | number } = {}): MediaChain {
    return this.#chain.withOp(
      'slides.update_chart',
      compact({ data: data as MediaArgJson, slide: slideArg(options.slide) })
    )
  }
  /**
   * Delete slides by 1-based index.
   *
   * @param slides - Slide indices to delete.
   * @returns A new chain with the slide deletion appended.
   */
  delete(slides: number[]): MediaChain {
    return this.#chain.withOp('slides.delete', { slides })
  }
  /**
   * Reorder slides.
   *
   * @param order - Desired 1-based order of all slides.
   * @returns A new chain with the slide reorder appended.
   */
  reorder(order: number[]): MediaChain {
    return this.#chain.withOp('slides.reorder', { order })
  }
  /**
   * Duplicate a slide.
   *
   * @param slide - 1-based index of the slide to duplicate.
   * @param options - Insertion settings.
   * @param options.at - Optional 1-based insertion position.
   * @returns A new chain with the duplication appended.
   */
  duplicate(slide: number, options: { at?: number } = {}): MediaChain {
    return this.#chain.withOp('slides.duplicate', compact({ slide, at: options.at }))
  }
}

/** `image.*` verbs (the runtime fuses adjacent image steps into one engine pass). */
export class ImageNamespace {
  readonly #chain: MediaChain
  constructor(chain: MediaChain) {
    this.#chain = chain
  }
  /**
   * Resize the image.
   *
   * @param options - Target dimensions and fit mode.
   * @returns A new chain with the resize appended.
   */
  resize(options: ResizeOptions): MediaChain {
    return this.#chain.withOp(
      'image.resize',
      compact({ width: options.width, height: options.height, fit: options.fit })
    )
  }
  /**
   * Re-encode to another format.
   *
   * @param to - Target image format token.
   * @param options - Encoding and metadata settings.
   * @param options.quality - Optional encoding quality.
   * @param options.stripMetadata - Whether to strip embedded metadata.
   * @returns A new chain with the format conversion appended.
   */
  format(to: string, options: { quality?: number; stripMetadata?: boolean } = {}): MediaChain {
    return this.#chain.withOp(
      'image.format',
      compact({ to, quality: options.quality, strip_metadata: options.stripMetadata })
    )
  }
  /**
   * Rotate clockwise.
   *
   * @param deg - Rotation angle in degrees.
   * @returns A new chain with the rotation appended.
   */
  rotate(deg: 90 | 180 | 270): MediaChain {
    return this.#chain.withOp('image.rotate', { deg: String(deg) })
  }
  /**
   * Flip the image.
   *
   * @param axis - Axis or axes to flip.
   * @returns A new chain with the flip appended.
   */
  flip(axis: 'horizontal' | 'vertical' | 'both'): MediaChain {
    return this.#chain.withOp('image.flip', { axis })
  }
  /**
   * Strip EXIF/ICC metadata.
   *
   * @returns A new chain with metadata stripping appended.
   */
  stripMetadata(): MediaChain {
    return this.#chain.withOp('image.strip_metadata', {})
  }
  /**
   * Draw vector primitives and text over the image.
   *
   * @param shapes - Annotations to draw in image coordinates.
   * @returns A new chain with the annotations appended.
   */
  annotate(shapes: ImageAnnotation[]): MediaChain {
    return this.#chain.withOp('image.annotate', { shapes })
  }
}

/** `audio.*` verbs. */
export class AudioNamespace {
  readonly #chain: MediaChain
  constructor(chain: MediaChain) {
    this.#chain = chain
  }
  /**
   * Transcribe speech. Terminal: resolves to text (or srt/vtt/json per `out`).
   *
   * @param options - Transcription settings.
   * @param options.language - Source language hint.
   * @param options.out - Requested transcript format.
   * @param options.translate - Whether to translate speech to English.
   * @returns A new chain with transcription appended.
   */
  transcribe(
    options: { language?: string; out?: 'txt' | 'srt' | 'vtt' | 'json'; translate?: boolean } = {}
  ): MediaChain {
    return this.#chain.withOp(
      'audio.transcribe',
      compact({ lang: options.language, out: options.out, translate: options.translate })
    )
  }
}

const targetArgs = (options: { sheet?: string | number }): Record<string, MediaArgValue> =>
  options.sheet === undefined ? {} : { sheet: options.sheet }

const slideArg = (slide: string | number | undefined): string | number | undefined => slide

const compact = (
  args: Record<string, MediaArgValue | undefined>
): Record<string, MediaArgValue> => {
  const out: Record<string, MediaArgValue> = {}
  for (const [k, v] of Object.entries(args)) {
    if (v !== undefined) out[k] = v
  }
  return out
}

/** The input shapes `mp(...)` accepts. */
export type ChainInput = StepPayload
