/**
 * Cross-environment executor adapter for AWS Bedrock's native Converse API.
 *
 * @module @nhtio/adk/batteries/llm/bedrock_converse/adapter
 *
 * @remarks
 * Targets `POST {baseURL}/model/{modelId}/converse` (and `/converse-stream` when `stream` is set)
 * over plain HTTPS with a Bedrock API key (`Authorization: Bearer ABSK…`). Deliberately NO AWS SDK
 * and no SigV4 signer: the battery must stay cross-environment and dependency-light, and a bearer
 * key removes the only reason to pull in a signer.
 *
 * Why a native battery rather than pointing `openai_chat_completions` at a Converse-backed gateway:
 * Converse is a content-BLOCK protocol with strict role alternation, a required `toolConfig`
 * whenever tool blocks appear, and tool results carried on `user` turns. A gateway must repair all
 * of that on your behalf — most notably by MERGING consecutive same-role turns — and that repair is
 * invisible in the response. For ordinary use it is fine; for anything that needs to know what the
 * VENDOR received it is fatal, because a gateway's fix is indistinguishable from vendor tolerance.
 * See the validation battery's "Which API surface a rule applies to" guide, and
 * {@link BedrockConverseAdapterOptions.alternationPolicy} for the `'reject'` escape hatch that lets
 * Converse's own error surface.
 *
 * Options layer as in every other battery: constructor baseline → `executor()` overrides →
 * per-iteration `ctx.stash.bedrockConverse`, re-validated each iteration.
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
  DEFAULT_CONVERSE_BUCKET_ORDER,
  buildConverseRequest,
  extractConverseGeneration,
  mediaToConverseImage,
  renderConverseToolResult,
  toolsToConverseTools,
} from './helpers'
import {
  E_BEDROCK_CONVERSE_CONTEXT_OVERFLOW,
  E_INVALID_BEDROCK_CONVERSE_OPTIONS,
  E_CONVERSE_ALTERNATION_VIOLATION,
  E_CONVERSE_INVALID_TOOL_INPUT,
  E_CONVERSE_MISSING_TOOL_CONFIG,
  E_CONVERSE_REQUEST_FAILED,
  E_CONVERSE_STREAM_ERROR,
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
  BedrockConverseAdapterOptions,
  BedrockConverseHelpers,
  ChatCompletionsRetryConfig,
  ConverseResponse,
} from './types'
import type {
  DispatchContext,
  DispatchExecutorFn,
  DispatchExecutorHelpers,
  TokenEncoding,
  TokenEncodingId,
} from '@nhtio/adk/types'

const nowIso = (): string => DateTime.now().toISO() ?? new Date().toISOString()

const DEFAULT_REGION = 'us-east-1'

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
  ...layers: Array<Partial<BedrockConverseAdapterOptions> | undefined>
): Partial<BedrockConverseAdapterOptions> => {
  const out: Record<string, unknown> = {}
  for (const layer of layers) {
    if (!layer) continue
    for (const [k, v] of Object.entries(layer)) if (v !== undefined) out[k] = v
  }
  return out as Partial<BedrockConverseAdapterOptions>
}

/**
 * Fill every injectable helper, preferring the caller's override.
 *
 * @param overrides - Caller-provided helper implementations.
 * @returns The complete set of resolved helpers.
 */
const resolveHelpers = (
  overrides: Partial<BedrockConverseHelpers> | undefined
): BedrockConverseHelpers => {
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
    toolsToConverseTools: pick('toolsToConverseTools', toolsToConverseTools),
    renderConverseToolResult: pick('renderConverseToolResult', renderConverseToolResult),
    buildConverseRequest: pick('buildConverseRequest', buildConverseRequest),
  } as BedrockConverseHelpers
}

/**
 * Native Bedrock Converse executor adapter.
 *
 * @example
 * ```ts
 * const adapter = new BedrockConverseAdapter({
 *   model: 'us.amazon.nova-2-lite-v1:0',
 *   apiKey: process.env.AWS_BEARER_TOKEN_BEDROCK,
 *   region: 'us-east-1',
 * })
 * const runner = new TurnRunner({ executorCallback: adapter.executor(), ... })
 * ```
 */
export class BedrockConverseAdapter {
  /** Per-iteration override key on `ctx.stash`. */
  public static readonly STASH_KEY = 'bedrockConverse' as const

  readonly #baseline: BedrockConverseAdapterOptions

  /**
   * Creates an adapter with validated baseline options.
   *
   * @param options - Constructor-baseline options, re-validated each iteration after overrides merge.
   * @throws {@link E_INVALID_BEDROCK_CONVERSE_OPTIONS} when `options` is invalid.
   */
  constructor(options: unknown) {
    this.#baseline = validateOptions(options)
  }

  /**
   * Narrowing guard for cross-realm instances.
   *
   * @param value - Value to test for adapter identity.
   * @returns Whether the value is a Bedrock Converse adapter.
   */
  public static isBedrockConverseAdapter(value: unknown): value is BedrockConverseAdapter {
    return isInstanceOf(value, 'BedrockConverseAdapter', BedrockConverseAdapter)
  }

  /**
   * Build a {@link DispatchExecutorFn} bound to the baseline plus optional executor-scope overrides.
   *
   * @param overrides - Higher precedence than the baseline, lower than `ctx.stash`.
   * @returns An executor bound to the resolved options.
   */
  executor(overrides?: Partial<BedrockConverseAdapterOptions>): DispatchExecutorFn {
    const baseline = this.#baseline
    const adapterClass = BedrockConverseAdapter
    return async (ctx: DispatchContext, helpers: DispatchExecutorHelpers): Promise<void> => {
      const warn = (message: string): void => {
        helpers.log.warn({ kind: 'helper-warning', message })
      }

      const stashRaw = ctx.stash.get(adapterClass.STASH_KEY, {}) as unknown
      const stashOverrides = isObject(stashRaw)
        ? (stashRaw as Partial<BedrockConverseAdapterOptions>)
        : {}
      const merged = validateOptions(mergeOptions(baseline, overrides, stashOverrides))
      if (
        merged.tokenEncoding !== undefined &&
        merged.tokenEncoding !== null &&
        merged.contextWindow === undefined
      ) {
        throw new E_INVALID_BEDROCK_CONVERSE_OPTIONS([
          'tokenEncoding is non-null but contextWindow is undefined',
        ])
      }
      const resolved = resolveHelpers(merged.helpers)
      const selfIdentity = 'assistant'
      const dispatchStreamId = uuidv6()

      // Converse wants toolResult.content[] blocks, so results render ahead of assembly.
      const renderedToolCallResults = new Map<
        ToolCall,
        Array<{ text?: string; json?: Record<string, unknown> }>
      >()
      for (const tc of ctx.turnToolCalls) {
        renderedToolCallResults.set(
          tc,
          await resolved.renderConverseToolResult({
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

      if (
        merged.tokenEncoding !== undefined &&
        merged.tokenEncoding !== null &&
        merged.contextWindow !== undefined
      ) {
        const encoding = merged.tokenEncoding
        let total = await estimateTokensOf(ctx.systemPrompt, encoding)
        for (const value of ctx.standingInstructions)
          total += await estimateTokensOf(value, encoding)
        for (const memory of ctx.turnMemories as Set<Memory>)
          total += await estimateTokensOf(memory.content, encoding)
        for (const retrievable of ctx.turnRetrievables)
          total += await estimateTokensOf(
            retrievable.inline
              ? (retrievable.content as any)
              : new Tokenizable(`[Reference available: ${retrievable.id}]`),
            encoding
          )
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
        if (tools.length > 0) {
          // Tool DECLARATIONS: the Bedrock wire ships tools as an array, which the PROVIDER
          // serializes server-side into the model's own format. Tally the tokens of the wire
          // tools JSON (`JSON.stringify`) as an honest FLOOR — a truthful lower bound. We add
          // a safe 10% margin to cover JSON structural overhead and nested formatting.
          const toolTokens = await estimateTokensOf(
            new Tokenizable(JSON.stringify(resolved.toolsToConverseTools(tools))),
            encoding
          )
          total += Math.ceil(toolTokens * 1.1)
        }
        if (total + (merged.maxTokens ?? 0) > merged.contextWindow) {
          throw new E_BEDROCK_CONVERSE_CONTEXT_OVERFLOW([
            total + (merged.maxTokens ?? 0),
            merged.contextWindow,
            encoding,
          ])
        }
      }

      const request = await resolved.buildConverseRequest({
        systemPrompt: ctx.systemPrompt,
        standingInstructions: ctx.standingInstructions,
        memories: ctx.turnMemories,
        retrievables: ctx.turnRetrievables,
        messages: ctx.turnMessages,
        thoughts: ctx.turnThoughts,
        toolCalls: ctx.turnToolCalls,
        tools: ctx.tools,
        renderedToolCallResults,
        bucketOrder: merged.bucketOrder ?? (DEFAULT_CONVERSE_BUCKET_ORDER as never),
        selfIdentity,
        thoughtSurfacing: merged.thoughtSurfacing ?? 'all-self',
        replayCompatibility: [],
        alternationPolicy: merged.alternationPolicy ?? 'merge',
        helpers: resolved,
        decodeMedia: mediaToConverseImage,
        unsupportedMediaPolicy: merged.unsupportedMediaPolicy,
        warn,
      })

      const inferenceConfig = {
        ...(merged.maxTokens !== undefined ? { maxTokens: merged.maxTokens } : {}),
        ...(merged.temperature !== undefined ? { temperature: merged.temperature } : {}),
        ...(merged.topP !== undefined ? { topP: merged.topP } : {}),
        ...(merged.stopSequences ? { stopSequences: merged.stopSequences } : {}),
      }
      const body = {
        ...request,
        ...(merged.toolChoice && request.toolConfig
          ? { toolConfig: { ...request.toolConfig, toolChoice: merged.toolChoice } }
          : {}),
        ...(Object.keys(inferenceConfig).length > 0 ? { inferenceConfig } : {}),
        ...(merged.additionalModelRequestFields
          ? { additionalModelRequestFields: merged.additionalModelRequestFields }
          : {}),
      }

      // The EXACT body about to be POSTed. An ADK-control key — stripped from the wire request.
      if (merged.onPromptAssembled) {
        try {
          merged.onPromptAssembled({
            battery: 'bedrock_converse',
            kind: 'request-body',
            messages: body.messages,
            tools: body.toolConfig?.tools,
            requestBody: body,
            streamed: merged.stream === true,
            streamId: dispatchStreamId,
          })
        } catch {
          /* observer errors are non-fatal */
        }
      }

      const base = (
        merged.baseURL ?? `https://bedrock-runtime.${merged.region ?? DEFAULT_REGION}.amazonaws.com`
      ).replace(/\/$/, '')
      const action = merged.stream === true ? 'converse-stream' : 'converse'
      // The model id contains ':' and '.', both legal in a path segment but worth encoding so a
      // future id with a reserved character does not silently reshape the URL.
      const url = `${base}/model/${encodeURIComponent(merged.model)}/${action}`
      const headers: Record<string, string> = { 'Content-Type': 'application/json' }
      if (merged.apiKey) headers.Authorization = `Bearer ${merged.apiKey}`

      // retry / timeout loop — mirrors openai_chat_completions/adapter.ts and
      // anthropic_messages/adapter.ts: same defaults, same backoff, same Retry-After handling,
      // same log shape. This battery has no dedicated request-timeout exception class, so an
      // exhausted timeout and an exhausted generic transport failure both nack with the
      // existing E_CONVERSE_STREAM_ERROR — only the log `kind` distinguishes them. No SigV4
      // signing to recompute per attempt: this battery sends only a static bearer key (see the
      // module docstring above), so there is nothing request-specific to re-derive on retry.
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
      let parsed: ConverseResponse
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
              ctx.nack(new E_CONVERSE_STREAM_ERROR([`Request timed out after ${timeoutMs}ms`]))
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
            ctx.nack(new E_CONVERSE_STREAM_ERROR([isError(err) ? err.message : String(err)]))
            return
          }

          if (!res.ok) {
            // Classify the two Converse-specific rejections BEFORE the generic retriable-status
            // check — both are terminal and actionable regardless of status code, and both
            // otherwise arrive as an undifferentiated ValidationException.
            if (/toolConfig/i.test(rawText)) {
              ctx.nack(new E_CONVERSE_MISSING_TOOL_CONFIG([rawText.slice(0, 400)]))
              return
            }
            if (/alternat|consecutive|must alternate/i.test(rawText)) {
              ctx.nack(new E_CONVERSE_ALTERNATION_VIOLATION([rawText.slice(0, 400)]))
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
            ctx.nack(new E_CONVERSE_REQUEST_FAILED([status, rawText.slice(0, 400)]))
            return
          }
          break
        }
        if (!res) return
        parsed = JSON.parse(rawText) as ConverseResponse
      } catch (err) {
        ctx.nack(new E_CONVERSE_STREAM_ERROR([isError(err) ? err.message : String(err)]))
        return
      } finally {
        // Runs on every exit from the loop above — success, an early `return` inside a `try`
        // still runs its enclosing `finally` — so the LAST attempt's link is disposed too, not
        // just the intermediate ones handled by the per-iteration `disposeLink()` call.
        disposeLink()
      }

      const { text, reasoning, toolUses, stopReason } = extractConverseGeneration(parsed)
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

      // Fallback recovery is consulted ONLY when the provider returned no structured tool use, so
      // a native toolUse always wins over a parsed one.
      const calls = toolUses.map((t) => ({ id: t.toolUseId, name: t.name, args: t.input }))
      if (calls.length === 0 && merged.localToolCallParser !== undefined && text.length > 0) {
        const parser = resolveToolCallParser(merged.localToolCallParser)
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
        helpers.log.trace({
          kind: 'converse-finish',
          message: `generation ended with stopReason=${stopReason ?? 'unknown'} and no tool use`,
          payload: { stopReason: stopReason ?? 'unknown' },
        })
        if (merged.autoAck) ctx.ack()
        return
      }

      for (const call of calls) {
        if (ctx.abortSignal.aborted) return
        // Resolve once at ingress; Converse sanitises only when rendering, so this preserves the
        // filtered id consistently for reporting, persistence, and any spool key.
        const callId = merged.toolCallIdFilter?.(call.id, ctx) ?? call.id
        const toolName = normalizeToolName(call.name)
        const tool = ctx.tools.get(toolName) as Tool | ArtifactTool | undefined
        const completedAt = nowIso()

        if (!isObject(call.args)) {
          const results = new Tokenizable(
            new E_CONVERSE_INVALID_TOOL_INPUT([JSON.stringify(call.args)]).message
          )
          helpers.reportToolCall(callId, { tool: toolName, args: {} })
          helpers.reportToolCall(callId, { results, isError: true, isComplete: true })
          await ctx.storeToolCall(
            new ToolCall({
              id: callId,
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
          helpers.reportToolCall(callId, { tool: toolName, args: call.args })
          helpers.reportToolCall(callId, { results, isError: true, isComplete: true })
          await ctx.storeToolCall(
            new ToolCall({
              id: callId,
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

        helpers.reportToolCall(callId, { tool: tool.name, args: call.args })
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
        helpers.reportToolCall(callId, { results, isError: isToolError, isComplete: true })
        await ctx.storeToolCall(
          new ToolCall({
            id: callId,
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
