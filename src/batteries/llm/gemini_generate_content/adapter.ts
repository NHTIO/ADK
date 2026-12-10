/**
 * Cross-environment executor adapter for Google's native Gemini `generateContent` endpoint.
 *
 * @module @nhtio/adk/batteries/llm/gemini_generate_content/adapter
 *
 * @remarks
 * Targets `POST {baseURL}/models/{model}:generateContent` (and `:streamGenerateContent` when
 * `stream` is set) — Gemini's OWN wire format, not an OpenAI-compatible façade in front of it.
 *
 * That distinction is the reason this battery exists. Pointing `openai_chat_completions` at a
 * Gemini-compatible gateway means some translator, not the ADK, decides how your primitives become
 * `contents[]` — including whether a `thoughtSignature` is stamped, whether consecutive same-role
 * turns get merged, and how a tool result is correlated to its call. For ordinary use that is fine.
 * For anything that needs to reason about what the VENDOR actually received — an ordering guard, a
 * wire-shape audit, a bug report against Google — the translation has to be ours and observable.
 * See the validation battery's "Which API surface a rule applies to" guide.
 *
 * Options layer exactly as the other batteries: constructor baseline → `executor()` overrides →
 * per-iteration `ctx.stash.geminiGenerateContent`, re-validated each iteration.
 */

import { DateTime } from 'luxon'
import { sha256 } from 'js-sha256'
import { v6 as uuidv6 } from 'uuid'
import { validateOptions } from './validation'
import { canonicalStringify } from '@nhtio/adk/common'
import { normalizeToolName } from '../chat_common/helpers'
import { isError, isObject, isInstanceOf } from '@nhtio/adk/guards'
import { resolveToolCallParser } from '../chat_common/tool_parsers'
import {
  computeBackoff,
  sleepWithJitter,
  parseRetryAfter,
  linkAbortSignals,
} from '@nhtio/adk/common'
import {
  ArtifactTool,
  Media,
  Memory,
  Message,
  SpooledArtifact,
  Thought,
  Tokenizable,
  Tool,
  ToolCall,
} from '@nhtio/adk/common'
import {
  DEFAULT_GEMINI_BUCKET_ORDER,
  buildGeminiRequest,
  extractGeminiGeneration,
  mediaToGeminiInlineData,
  renderGeminiToolResult,
  toolsToGeminiTools,
} from './helpers'
import {
  E_GEMINI_GENERATE_CONTENT_CONTEXT_OVERFLOW,
  E_INVALID_GEMINI_GENERATE_CONTENT_OPTIONS,
  E_GEMINI_INVALID_TOOL_CALL_ARGS,
  E_GEMINI_MISSING_THOUGHT_SIGNATURE,
  E_GEMINI_REQUEST_FAILED,
  E_GEMINI_STREAM_ERROR,
} from './exceptions'
import {
  descriptionToChatCompletionsJsonSchema,
  filterThoughts,
  renderChatCompletionsSystemPrompt,
  renderFirstPartyRetrievables,
  renderMemories,
  renderRetrievableSafetyDirective,
  renderRetrievables,
  renderStandingInstructions,
  renderThirdPartyPrivateRetrievables,
  renderThirdPartyPublicRetrievables,
  renderThought,
  renderTrustedContent,
  renderUntrustedContent,
} from '../chat_common/helpers'
import type {
  DispatchContext,
  DispatchExecutorFn,
  DispatchExecutorHelpers,
  TokenEncoding,
  TokenEncodingId,
} from '@nhtio/adk/types'
import type {
  ChatCompletionsRetryConfig,
  GeminiGenerateContentAdapterOptions,
  GeminiGenerateContentHelpers,
  GeminiGenerateContentResponse,
} from './types'

const nowIso = (): string => DateTime.now().toISO() ?? new Date().toISOString()

const DEFAULT_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta'
/**
 * Google's documented portable sentinel for replaying tool history that did not originate from a
 * Gemini reasoning session. See the option's TSDoc for why this is the default.
 */
const DEFAULT_SENTINEL = 'skip_thought_signature_validator'

const estimateTokensOf = async (
  value: { estimateTokens: (encoding: TokenEncoding) => number | Promise<number> },
  encoding: TokenEncodingId
): Promise<number> => Promise.resolve(value.estimateTokens(encoding as TokenEncoding))

const computeChecksum = (tool: string, args: Record<string, unknown>): string =>
  sha256(`${tool}:${canonicalStringify(args)}`)

/**
 * Merge the three option layers, later winning.
 *
 * @param layers - Option layers in increasing precedence order.
 * @returns The merged options with undefined values omitted.
 */
const mergeOptions = (
  ...layers: Array<Partial<GeminiGenerateContentAdapterOptions> | undefined>
): Partial<GeminiGenerateContentAdapterOptions> => {
  const out: Record<string, unknown> = {}
  for (const layer of layers) {
    if (!layer) continue
    for (const [k, v] of Object.entries(layer)) if (v !== undefined) out[k] = v
  }
  return out as Partial<GeminiGenerateContentAdapterOptions>
}

/**
 * Fill every injectable helper, preferring the caller's override.
 *
 * @param overrides - Caller-provided helper implementations.
 * @returns The complete set of resolved helpers.
 */
const resolveHelpers = (
  overrides: Partial<GeminiGenerateContentHelpers> | undefined
): GeminiGenerateContentHelpers => {
  const src = (overrides ?? {}) as Record<string, unknown>
  const pick = <T>(key: string, fallback: T): T => (src[key] as T | undefined) ?? fallback
  return {
    descriptionToChatCompletionsJsonSchema: pick(
      'descriptionToChatCompletionsJsonSchema',
      descriptionToChatCompletionsJsonSchema
    ),
    renderUntrustedContent: pick('renderUntrustedContent', renderUntrustedContent),
    renderTrustedContent: pick('renderTrustedContent', renderTrustedContent),
    renderStandingInstructions: pick('renderStandingInstructions', renderStandingInstructions),
    renderMemories: pick('renderMemories', renderMemories),
    renderRetrievables: pick('renderRetrievables', renderRetrievables),
    renderRetrievableSafetyDirective: pick(
      'renderRetrievableSafetyDirective',
      renderRetrievableSafetyDirective
    ),
    renderFirstPartyRetrievables: pick(
      'renderFirstPartyRetrievables',
      renderFirstPartyRetrievables
    ),
    renderThirdPartyPublicRetrievables: pick(
      'renderThirdPartyPublicRetrievables',
      renderThirdPartyPublicRetrievables
    ),
    renderThirdPartyPrivateRetrievables: pick(
      'renderThirdPartyPrivateRetrievables',
      renderThirdPartyPrivateRetrievables
    ),
    renderThought: pick('renderThought', renderThought),
    filterThoughts: pick('filterThoughts', filterThoughts),
    renderChatCompletionsSystemPrompt: pick(
      'renderChatCompletionsSystemPrompt',
      renderChatCompletionsSystemPrompt
    ),
    toolsToGeminiTools: pick('toolsToGeminiTools', toolsToGeminiTools),
    renderGeminiToolResult: pick('renderGeminiToolResult', renderGeminiToolResult),
    buildGeminiRequest: pick('buildGeminiRequest', buildGeminiRequest),
  } as GeminiGenerateContentHelpers
}

/**
 * Native Gemini `generateContent` executor adapter.
 *
 * @example
 * ```ts
 * const adapter = new GeminiGenerateContentAdapter({
 *   model: 'gemini-2.5-flash-lite',
 *   apiKey: process.env.GEMINI_API_KEY,
 * })
 * const runner = new TurnRunner({ executorCallback: adapter.executor(), ... })
 * ```
 */
export class GeminiGenerateContentAdapter {
  /** Per-iteration override key on `ctx.stash`. */
  public static readonly STASH_KEY = 'geminiGenerateContent' as const

  readonly #baseline: GeminiGenerateContentAdapterOptions

  /**
   * Creates an adapter with validated baseline options.
   *
   * @param options - Constructor-baseline options, re-validated every iteration after overrides merge.
   * @throws {@link E_INVALID_GEMINI_GENERATE_CONTENT_OPTIONS} when `options` is invalid.
   */
  constructor(options: unknown) {
    this.#baseline = validateOptions(options)
  }

  /**
   * Narrowing guard for cross-realm instances.
   *
   * @param value - Value to test for adapter identity.
   * @returns Whether the value is a Gemini adapter.
   */
  public static isGeminiGenerateContentAdapter(
    value: unknown
  ): value is GeminiGenerateContentAdapter {
    return isInstanceOf(value, 'GeminiGenerateContentAdapter', GeminiGenerateContentAdapter)
  }

  /**
   * Build a {@link DispatchExecutorFn} bound to the baseline plus optional executor-scope overrides.
   *
   * @param overrides - Higher precedence than the baseline, lower than `ctx.stash`.
   * @returns An executor bound to the resolved options.
   */
  executor(overrides?: Partial<GeminiGenerateContentAdapterOptions>): DispatchExecutorFn {
    const baseline = this.#baseline
    const adapterClass = GeminiGenerateContentAdapter
    return async (ctx: DispatchContext, helpers: DispatchExecutorHelpers): Promise<void> => {
      const warn = (message: string): void => {
        helpers.log.warn({ kind: 'helper-warning', message })
      }

      // ── merge & validate ────────────────────────────────────────────────
      const stashRaw = ctx.stash.get(adapterClass.STASH_KEY, {}) as unknown
      const stashOverrides = isObject(stashRaw)
        ? (stashRaw as Partial<GeminiGenerateContentAdapterOptions>)
        : {}
      const merged = validateOptions(mergeOptions(baseline, overrides, stashOverrides))
      if (
        merged.tokenEncoding !== undefined &&
        merged.tokenEncoding !== null &&
        merged.contextWindow === undefined
      ) {
        throw new E_INVALID_GEMINI_GENERATE_CONTENT_OPTIONS([
          'tokenEncoding is non-null but contextWindow is undefined',
        ])
      }
      const resolved = resolveHelpers(merged.helpers)
      const selfIdentity = 'assistant'
      const dispatchStreamId = uuidv6()

      // ── pre-render tool results ─────────────────────────────────────────
      // Gemini wants an OBJECT in functionResponse.response, so results are rendered ahead of
      // assembly and keyed by the live ToolCall instance. Keying by id lets a duplicate id
      // overwrite an earlier result before assembly.
      const renderedToolCallResults = new Map<ToolCall, Record<string, unknown>>()
      for (const tc of ctx.turnToolCalls) {
        renderedToolCallResults.set(
          tc,
          await resolved.renderGeminiToolResult({
            toolCall: tc,
            results: tc.results as never,
            tool: ctx.tools.get(tc.tool) as Tool | ArtifactTool | undefined,
            renderUntrustedContent: resolved.renderUntrustedContent,
            renderTrustedContent: resolved.renderTrustedContent,
            unsupportedMediaPolicy: merged.unsupportedMediaPolicy ?? 'throw',
            warn,
          })
        )
      }

      // ── context window enforcement ───────────────────────────────────────
      if (
        merged.tokenEncoding !== undefined &&
        merged.tokenEncoding !== null &&
        merged.contextWindow !== undefined
      ) {
        const encoding = merged.tokenEncoding
        let total = await estimateTokensOf(ctx.systemPrompt, encoding)
        for (const value of ctx.standingInstructions)
          total += await estimateTokensOf(value, encoding)
        for (const memory of ctx.turnMemories as Set<Memory>) {
          total += await estimateTokensOf(memory.content, encoding)
        }
        for (const retrievable of ctx.turnRetrievables) {
          total += await estimateTokensOf(
            retrievable.inline
              ? (retrievable.content as any)
              : new Tokenizable(`[Reference available: ${retrievable.id}]`),
            encoding
          )
        }
        for (const message of ctx.turnMessages) {
          if (message.content !== undefined)
            total += await estimateTokensOf(message.content, encoding)
        }
        for (const thought of ctx.turnThoughts)
          total += await estimateTokensOf(thought.content, encoding)
        for (const result of renderedToolCallResults.values()) {
          total += await estimateTokensOf(new Tokenizable(JSON.stringify(result)), encoding)
        }
        const tools = ctx.tools.visible()
        // Tool DECLARATIONS: the Gemini wire ships tools as an array, which the PROVIDER
        // serializes server-side into the model's own format. Tally the tokens of the wire
        // tools JSON (`JSON.stringify`) as an honest FLOOR — a truthful lower bound. We add
        // a highly conservative 50% margin to cover JSON structural overhead and nested formatting.
        if (tools.length > 0) {
          const toolTokens = await estimateTokensOf(
            new Tokenizable(JSON.stringify(resolved.toolsToGeminiTools(tools))),
            encoding
          )
          total += Math.ceil(toolTokens * 1.5)
        }
        if (total + (merged.maxOutputTokens ?? 0) > merged.contextWindow) {
          throw new E_GEMINI_GENERATE_CONTENT_CONTEXT_OVERFLOW([
            total + (merged.maxOutputTokens ?? 0),
            merged.contextWindow,
            encoding,
          ])
        }
      }

      // ── assemble ────────────────────────────────────────────────────────
      const request = await resolved.buildGeminiRequest({
        systemPrompt: ctx.systemPrompt,
        standingInstructions: ctx.standingInstructions,
        memories: ctx.turnMemories,
        retrievables: ctx.turnRetrievables,
        messages: ctx.turnMessages,
        thoughts: ctx.turnThoughts,
        toolCalls: ctx.turnToolCalls,
        tools: ctx.tools,
        renderedToolCallResults,
        bucketOrder: merged.bucketOrder ?? (DEFAULT_GEMINI_BUCKET_ORDER as never),
        selfIdentity,
        thoughtSurfacing: merged.thoughtSurfacing ?? 'all-self',
        replayCompatibility: [],
        thoughtSignatureSentinel:
          merged.thoughtSignatureSentinel === undefined
            ? DEFAULT_SENTINEL
            : merged.thoughtSignatureSentinel,
        helpers: resolved,
        decodeMedia: mediaToGeminiInlineData,
        unsupportedMediaPolicy: merged.unsupportedMediaPolicy,
        warn,
      })

      const generationConfig = {
        ...(merged.maxOutputTokens !== undefined
          ? { maxOutputTokens: merged.maxOutputTokens }
          : {}),
        ...(merged.temperature !== undefined ? { temperature: merged.temperature } : {}),
        ...(merged.topP !== undefined ? { topP: merged.topP } : {}),
        ...(merged.topK !== undefined ? { topK: merged.topK } : {}),
        ...(merged.stopSequences ? { stopSequences: merged.stopSequences } : {}),
        ...(merged.thinkingConfig ? { thinkingConfig: merged.thinkingConfig } : {}),
      }
      const body = {
        ...request,
        ...(Object.keys(generationConfig).length > 0 ? { generationConfig } : {}),
        ...(merged.toolConfig ? { toolConfig: merged.toolConfig } : {}),
        ...(merged.safetySettings ? { safetySettings: merged.safetySettings } : {}),
      }

      // Prompt-assembled tap: the EXACT body about to be POSTed. An ADK-control key — stripped
      // from the wire request, never sent. Observer errors are swallowed so a tap can never
      // corrupt a generation.
      if (merged.onPromptAssembled) {
        try {
          merged.onPromptAssembled({
            battery: 'gemini_generate_content',
            kind: 'request-body',
            messages: body.contents,
            tools: body.tools,
            requestBody: body,
            streamed: merged.stream === true,
            streamId: dispatchStreamId,
          })
        } catch {
          /* observer errors are non-fatal */
        }
      }

      // ── dispatch ────────────────────────────────────────────────────────
      const base = (merged.baseURL ?? DEFAULT_BASE_URL).replace(/\/$/, '')
      const action = merged.stream === true ? 'streamGenerateContent' : 'generateContent'
      const url = `${base}/models/${merged.model}:${action}`
      const headers: Record<string, string> = { 'Content-Type': 'application/json' }
      if (merged.apiKey) {
        // Google's own endpoint wants x-goog-api-key; several gateways in front of it accept only
        // Authorization, hence the switch rather than sending both.
        if (merged.useBearerAuth === true) headers.Authorization = `Bearer ${merged.apiKey}`
        else headers['x-goog-api-key'] = merged.apiKey
      }

      // retry / timeout loop — mirrors openai_chat_completions/adapter.ts and
      // anthropic_messages/adapter.ts: same defaults, same backoff, same Retry-After handling,
      // same log shape. This battery has no dedicated request-timeout exception class, so an
      // exhausted timeout and an exhausted generic transport failure both nack with the
      // existing E_GEMINI_STREAM_ERROR — only the log `kind` distinguishes them.
      const retryCfg: ChatCompletionsRetryConfig = {
        maxAttempts: merged.retry?.maxAttempts ?? 1,
        baseDelayMs: merged.retry?.baseDelayMs ?? 500,
        maxDelayMs: merged.retry?.maxDelayMs ?? 30_000,
        retriableStatuses: merged.retry?.retriableStatuses ?? [429, 502, 503, 504],
        honorRetryAfter: merged.retry?.honorRetryAfter ?? true,
      }

      const doFetch = merged.fetch ?? globalThis.fetch
      const maxAttempts = retryCfg.maxAttempts ?? 1

      let res: Response | undefined
      let attempt = 1
      // Each retry attempt re-links to the long-lived ctx.abortSignal — dispose the PRIOR
      // attempt's link before making a new one, else N retries leave N stale listeners on
      // ctx.abortSignal for the rest of the turn. The outer `finally` below disposes the LAST
      // attempt's link too, on every exit path (success, terminal error, or abort) — without it
      // the fallback path's listener (used when native AbortSignal.any is unavailable) never
      // detaches from ctx.abortSignal after the final attempt.
      let disposeLink: () => void = () => {}
      let rawText = ''
      let parsed: GeminiGenerateContentResponse
      try {
        while (attempt <= maxAttempts) {
          if (ctx.abortSignal.aborted) return

          const internalController = new AbortController()
          disposeLink()
          const { signal: linkedSignal, dispose: disposeCurrentLink } = linkAbortSignals([
            ctx.abortSignal,
            internalController.signal,
          ])
          disposeLink = disposeCurrentLink
          // Start the per-attempt timer only AFTER the signal link is built. `disposeLink()` and
          // `linkAbortSignals()` can throw synchronously; if the timer were already running, the
          // outer `finally` would dispose the link but leave this attempt's timer armed. Nothing
          // that can throw runs between this `setTimeout` and the `try` below, whose completion
          // and rejection paths both clear it.
          let timeoutHandle: ReturnType<typeof setTimeout> | undefined
          const timeoutMs = merged.timeoutMs ?? 0
          if (timeoutMs > 0) {
            timeoutHandle = setTimeout(() => internalController.abort(), timeoutMs)
          }

          try {
            // The per-attempt timeout/abort link must stay live through BOTH the fetch call and
            // the body read below — this battery has no incremental SSE parsing, so `res.text()`
            // buffering the entire body is the only phase a stalled upstream can hang in, and it
            // needs the same bound the fetch phase gets (previously the timeout was cleared right
            // after headers arrived, leaving the body read unbounded).
            res = await doFetch(url, {
              method: 'POST',
              headers,
              body: JSON.stringify(body),
              signal: linkedSignal,
            })
            rawText = await res.text()
            if (timeoutHandle !== undefined) clearTimeout(timeoutHandle)
          } catch (err) {
            if (timeoutHandle !== undefined) clearTimeout(timeoutHandle)
            if (ctx.abortSignal.aborted) return
            if (internalController.signal.aborted) {
              helpers.log.warn({
                kind: 'request-timeout',
                message: `Request timed out after ${timeoutMs}ms on attempt ${attempt}/${maxAttempts}`,
                payload: { timeoutMs, attempt, maxAttempts },
              })
              if (attempt < maxAttempts) {
                const delay = computeBackoff(attempt, retryCfg)
                helpers.log.debug({
                  kind: 'retry-attempt',
                  message: `Retrying after request timeout in ~${delay}ms (attempt ${attempt + 1}/${maxAttempts})`,
                  payload: {
                    reason: 'request-timeout',
                    delayMs: delay,
                    attempt: attempt + 1,
                    maxAttempts,
                  },
                })
                await sleepWithJitter(delay, ctx.abortSignal)
                attempt += 1
                continue
              }
              ctx.nack(new E_GEMINI_STREAM_ERROR([`Request timed out after ${timeoutMs}ms`]))
              return
            }
            helpers.log.error({
              kind: 'transport-error',
              message: `Transport failure on attempt ${attempt}/${maxAttempts}: ${isError(err) ? err.message : String(err)}`,
              payload: {
                attempt,
                maxAttempts,
                detail: isError(err) ? err.message : String(err),
              },
            })
            if (attempt < maxAttempts) {
              const delay = computeBackoff(attempt, retryCfg)
              helpers.log.debug({
                kind: 'retry-attempt',
                message: `Retrying after transport failure in ~${delay}ms (attempt ${attempt + 1}/${maxAttempts})`,
                payload: {
                  reason: 'transport-error',
                  delayMs: delay,
                  attempt: attempt + 1,
                  maxAttempts,
                },
              })
              await sleepWithJitter(delay, ctx.abortSignal)
              attempt += 1
              continue
            }
            ctx.nack(new E_GEMINI_STREAM_ERROR([isError(err) ? err.message : String(err)]))
            return
          }

          if (!res.ok) {
            // Classify the vendor's own signature rejection separately, and BEFORE the generic
            // retriable-status check — it is a terminal, actionable error regardless of status
            // code, and Gemini's generic INVALID_ARGUMENT body gives a caller nothing to act on.
            if (/thought_signature|thoughtSignature/i.test(rawText)) {
              ctx.nack(new E_GEMINI_MISSING_THOUGHT_SIGNATURE([rawText.slice(0, 400)]))
              return
            }
            const status = res.status
            const retriable = (retryCfg.retriableStatuses ?? [429, 502, 503, 504]).includes(status)
            if (retriable && attempt < maxAttempts) {
              let delay = computeBackoff(attempt, retryCfg)
              let retryAfterMs: number | undefined
              if (retryCfg.honorRetryAfter !== false) {
                const ra = res.headers.get('Retry-After')
                if (ra) {
                  const raMs = parseRetryAfter(ra)
                  if (raMs > 0) {
                    retryAfterMs = raMs
                    delay = Math.min(Math.max(delay, raMs), retryCfg.maxDelayMs ?? 30_000)
                  }
                }
              }
              helpers.log.warn({
                kind: 'retry-attempt',
                message: `HTTP ${status} on attempt ${attempt}/${maxAttempts}; retrying in ~${delay}ms`,
                payload: {
                  reason: 'http-status',
                  status,
                  delayMs: delay,
                  ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
                  attempt: attempt + 1,
                  maxAttempts,
                },
              })
              await sleepWithJitter(delay, ctx.abortSignal)
              attempt += 1
              continue
            }
            helpers.log.error({
              kind: 'http-error',
              message: `HTTP ${status} (terminal): ${rawText.slice(0, 256)}`,
              payload: { status, body: rawText, attempt, maxAttempts, retriable },
            })
            ctx.nack(new E_GEMINI_REQUEST_FAILED([status, rawText.slice(0, 400)]))
            return
          }
          break
        }
        if (!res) return
        parsed = JSON.parse(rawText) as GeminiGenerateContentResponse
      } catch (err) {
        ctx.nack(new E_GEMINI_STREAM_ERROR([isError(err) ? err.message : String(err)]))
        return
      } finally {
        // Runs on every exit from the loop above — success, an early `return` inside a `try`
        // still runs its enclosing `finally` — so the LAST attempt's link is disposed too, not
        // just the intermediate ones handled by the per-iteration `disposeLink()` call.
        disposeLink()
      }

      // ── interpret ───────────────────────────────────────────────────────
      const { text, reasoning, functionCalls, finishReason } = extractGeminiGeneration(parsed)
      const responseId = uuidv6()

      if (text.length > 0) {
        const messageId = `${responseId}:message`
        helpers.reportMessage(messageId, text, { isComplete: true })
        await ctx.storeMessage(
          new Message({
            id: messageId,
            role: 'assistant',
            content: text,
            identity: selfIdentity,
            createdAt: nowIso(),
            updatedAt: nowIso(),
          })
        )
      }
      if (reasoning.length > 0) {
        const thoughtId = `${responseId}:thought`
        helpers.reportThought(thoughtId, reasoning, { isComplete: true })
        await ctx.storeThought(
          new Thought({
            id: thoughtId,
            content: reasoning,
            identity: selfIdentity,
            createdAt: nowIso(),
            updatedAt: nowIso(),
          })
        )
      }

      // Fallback recovery: only consulted when the provider returned NO structured calls, so a
      // native functionCall always wins over a parsed one.
      let calls = functionCalls.map((c) => ({ id: uuidv6(), name: c.name, args: c.args }))
      if (calls.length === 0 && merged.localToolCallParser !== undefined && text.length > 0) {
        const parser = resolveToolCallParser(merged.localToolCallParser)
        // The parser returns { calls, cleanedText } — not an iterable of calls — and the
        // second argument carries the tool names actually offered this turn so a parser can
        // reject a hallucinated name rather than manufacture a call for it.
        const recovered = parser(text, { toolNames: ctx.tools.all().map((t) => t.name) })
        for (const call of recovered.calls) {
          calls.push({
            id: uuidv6(),
            name: call.name,
            args: (call.arguments ?? {}) as Record<string, unknown>,
          })
        }
      }

      if (merged.onRawGeneration) {
        try {
          merged.onRawGeneration({
            rawText: text,
            cleanedText: text,
            reasoning: reasoning.length > 0 ? [reasoning] : [],
            toolCalls: calls.map((c) => ({ name: c.name, arguments: c.args as never })),
            streamed: merged.stream === true,
            streamId: dispatchStreamId,
          })
        } catch {
          /* observer errors are non-fatal */
        }
      }

      if (calls.length === 0) {
        // `finishReason` is recorded for the caller; an empty generation is NOT an error here —
        // it is a real vendor outcome and the runner decides what to do with it.
        helpers.log.trace({
          kind: 'gemini-finish',
          message: `generation ended with finishReason=${finishReason ?? 'unknown'} and no function calls`,
          payload: { finishReason: finishReason ?? 'unknown' },
        })
        if (merged.autoAck) ctx.ack()
        return
      }

      for (const call of calls) {
        if (ctx.abortSignal.aborted) return
        const toolName = normalizeToolName(call.name)
        const tool = ctx.tools.get(toolName) as Tool | ArtifactTool | undefined
        const completedAt = nowIso()

        if (!isObject(call.args)) {
          const results = new Tokenizable(
            new E_GEMINI_INVALID_TOOL_CALL_ARGS([JSON.stringify(call.args)]).message
          )
          helpers.reportToolCall(call.id, { tool: toolName, args: {} })
          helpers.reportToolCall(call.id, { results, isError: true, isComplete: true })
          await ctx.storeToolCall(
            new ToolCall({
              id: call.id,
              tool: toolName,
              args: {},
              checksum: computeChecksum(toolName, {}),
              isComplete: true,
              isError: true,
              results,
              createdAt: completedAt,
              updatedAt: completedAt,
              completedAt,
            })
          )
          continue
        }

        if (!tool) {
          const available = ctx.tools
            .all()
            .map((t) => t.name)
            .sort()
          const results = new Tokenizable(
            available.length > 0
              ? `Tool not found: ${toolName}. Available tools: ${available.join(', ')}.`
              : `Tool not found: ${toolName}. No tools are available this turn.`
          )
          helpers.reportToolCall(call.id, { tool: toolName, args: call.args })
          helpers.reportToolCall(call.id, { results, isError: true, isComplete: true })
          await ctx.storeToolCall(
            new ToolCall({
              id: call.id,
              tool: toolName,
              args: call.args,
              checksum: computeChecksum(toolName, call.args),
              isComplete: true,
              isError: true,
              results,
              createdAt: completedAt,
              updatedAt: completedAt,
              completedAt,
            })
          )
          continue
        }

        helpers.reportToolCall(call.id, { tool: tool.name, args: call.args })
        let results: Tokenizable | SpooledArtifact | SpooledArtifact[] | Media | Media[] =
          new Tokenizable('')
        let isToolError = false
        try {
          const raw = await tool.executor(ctx)(call.args)
          results = Tokenizable.isTokenizable(raw)
            ? raw
            : new Tokenizable(typeof raw === 'string' ? raw : JSON.stringify(raw ?? ''))
        } catch (err) {
          isToolError = true
          results = new Tokenizable(isError(err) ? err.message : String(err))
        }
        const finishedAt = nowIso()
        helpers.reportToolCall(call.id, { results, isError: isToolError, isComplete: true })
        await ctx.storeToolCall(
          new ToolCall({
            id: call.id,
            tool: tool.name,
            args: call.args,
            checksum: computeChecksum(tool.name, call.args),
            isComplete: true,
            isError: isToolError,
            results,
            createdAt: finishedAt,
            updatedAt: finishedAt,
            completedAt: finishedAt,
          })
        )
      }
    }
  }
}
