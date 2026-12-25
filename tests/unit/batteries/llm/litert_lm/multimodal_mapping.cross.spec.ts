// Unit coverage for the LiteRT-LM multimodal MAPPING (0c) — env-neutral, no engine/WASM, runs in node
// + browser. Drives `buildLiteRtConversationInput` directly to prove a user Message with attachments
// maps to a LiteRT content-item array (`[{type:'text'}, {type:'image', data:Uint8Array}]`) when the
// matching modality flag is on, and degrades via `unsupportedMediaPolicy` when off. The text-only path
// (no attachments) stays a plain string `content`.
//
// NOTE: this is the BUILD half of the LiteRT multimodal feature. Whether the 0.21.0 WASM runtime
// actually HONORS image/audio content items is GATED ON A REAL-MODEL PROOF (the browser matrix
// `litert-gemma-mm-probe`) — the published types over-promise, the tool_calls lesson. If the WASM
// ignores it, the documented degrade path (this spec's `policy:'throw'`/synthetic cases) is the answer.

import { DateTime } from 'luxon'
import { describe, expect, it } from 'vitest'
import { SUPPORTED_IMAGE_MIME_TYPES, SUPPORTED_AUDIO_MIME_TYPES, Backend } from '@litert-lm/core'
import {
  Tokenizable,
  Message,
  Thought,
  ToolCall,
  Memory,
  Retrievable,
  Media,
  ToolRegistry,
  inMemoryMediaReader,
} from '@nhtio/adk/common'
import {
  LITERT_IMAGE_MIME_TYPES,
  LITERT_AUDIO_MIME_TYPES,
  LITERT_GPU_BACKEND,
  LITERT_CPU_BACKEND,
} from '../../../../../src/batteries/llm/litert_lm/provider_constants'
import {
  buildLiteRtConversationInput,
  renderMediaToLiteRtContent,
  defaultRenderUntrustedContent,
  defaultRenderTrustedContent,
  defaultRenderStandingInstructions,
  defaultRenderMemories,
  defaultRenderRetrievables,
  defaultRenderRetrievableSafetyDirective,
  defaultRenderFirstPartyRetrievables,
  defaultRenderThirdPartyPublicRetrievables,
  defaultRenderThirdPartyPrivateRetrievables,
  defaultRenderThought,
  defaultFilterThoughts,
  defaultRenderChatCompletionsSystemPrompt,
  defaultToolsToLiteRtTools,
} from '@nhtio/adk/batteries/llm/litert_lm'
import type { LiteRtMessage, LiteRtMessageContentItem } from '@nhtio/adk/batteries/llm/litert_lm'

const dt = (iso: string) => DateTime.fromISO(iso, { zone: 'utc' })

// Tiny 1x1 PNG (red) — enough bytes for a real base64 round-trip; content is irrelevant to mapping.
const PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53,
  0xde, 0x00, 0x00, 0x00, 0x0c, 0x49, 0x44, 0x41, 0x54, 0x08, 0xd7, 0x63, 0xf8, 0xcf, 0xc0, 0x00,
  0x00, 0x00, 0x03, 0x00, 0x01,
])

const imageMessage = (): Message => {
  const createdAt = dt('2026-01-01T12:00:00Z')
  return new Message({
    id: 'u-img',
    role: 'user',
    content: 'What is in this picture?',
    attachments: [
      Media.userAttachment({
        id: 'img-1',
        kind: 'image',
        mimeType: 'image/png',
        filename: 'red.png',
        reader: inMemoryMediaReader(PNG_BYTES),
      }),
    ],
    createdAt,
    updatedAt: createdAt,
  })
}

const baseInput = (overrides: Record<string, unknown>) => ({
  systemPrompt: new Tokenizable('You are a vision assistant.'),
  standingInstructions: new Set<Tokenizable>(),
  memories: new Set<Memory>(),
  retrievables: new Set<Retrievable>(),
  messages: new Set<Message>(),
  thoughts: new Set<Thought>(),
  toolCalls: new Set<ToolCall>(),
  tools: new ToolRegistry(),
  renderedToolCallResults: new Map<string, LiteRtMessageContentItem>(),
  bucketOrder: ['standingInstructions', 'memories', 'retrievables', 'timeline'] as never,
  selfIdentity: 'assistant',
  thoughtSurfacing: 'all-self' as const,
  replayCompatibility: [] as string[],
  toolsToLiteRtTools: defaultToolsToLiteRtTools,
  renderThought: defaultRenderThought,
  filterThoughts: defaultFilterThoughts,
  renderUntrustedContent: defaultRenderUntrustedContent,
  renderTrustedContent: defaultRenderTrustedContent,
  renderChatCompletionsSystemPrompt: defaultRenderChatCompletionsSystemPrompt,
  renderStandingInstructions: defaultRenderStandingInstructions,
  renderMemories: defaultRenderMemories,
  renderRetrievables: defaultRenderRetrievables,
  renderRetrievableSafetyDirective: defaultRenderRetrievableSafetyDirective,
  renderFirstPartyRetrievables: defaultRenderFirstPartyRetrievables,
  renderThirdPartyPublicRetrievables: defaultRenderThirdPartyPublicRetrievables,
  renderThirdPartyPrivateRetrievables: defaultRenderThirdPartyPrivateRetrievables,
  ...overrides,
})

const userMessages = (out: { messages: LiteRtMessage[] }) =>
  out.messages.filter((m) => m.role === 'user')

describe('LiteRT-LM multimodal mapping — buildLiteRtConversationInput', () => {
  it('keeps local optional-peer constants in sync with upstream', () => {
    expect([...LITERT_IMAGE_MIME_TYPES].sort()).toEqual([...SUPPORTED_IMAGE_MIME_TYPES].sort())
    expect([...LITERT_AUDIO_MIME_TYPES].sort()).toEqual([...SUPPORTED_AUDIO_MIME_TYPES].sort())
    expect(LITERT_GPU_BACKEND).toBe(Backend.GPU)
    expect(LITERT_CPU_BACKEND).toBe(Backend.CPU)
  })

  it.each([
    ['image', 'IMAGE/PNG; charset=binary', true],
    ['image', 'image/jpg', false],
    ['image', 'image/webp', false],
    ['audio', 'AUDIO/X-WAV; codecs=pcm', true],
    ['audio', 'audio/mp3', true],
    ['audio', 'audio/webm', false],
  ] as const)('routes %s MIME %s according to support (%s)', async (kind, mimeType, supported) => {
    const bytes = new Uint8Array([1, 2, 3])
    const media = Media.userAttachment({
      id: 'mime-test',
      kind,
      mimeType,
      filename: 'test-file',
      reader: inMemoryMediaReader(bytes),
    })
    const base = {
      media,
      nonce: 'mime-test',
      modalityEnabled: true,
      renderUntrustedContent: defaultRenderUntrustedContent,
      renderTrustedContent: defaultRenderTrustedContent,
    }
    if (supported) {
      for (const unsupportedMediaPolicy of ['throw', 'synthetic-description'] as const) {
        expect(await renderMediaToLiteRtContent({ ...base, unsupportedMediaPolicy })).toEqual([
          { type: kind, data: bytes },
        ])
      }
    } else {
      await expect(
        renderMediaToLiteRtContent({ ...base, unsupportedMediaPolicy: 'throw' })
      ).rejects.toThrow(/does not support media/i)
      const result = await renderMediaToLiteRtContent({
        ...base,
        unsupportedMediaPolicy: 'synthetic-description',
      })
      expect(result).toHaveLength(1)
      expect(result[0]?.type).toBe('text')
      expect(JSON.stringify(result)).toContain('test-file')
    }
  })
  it('maps an image attachment to a content-item array with exact bytes when vision is enabled', async () => {
    const out = await buildLiteRtConversationInput(
      baseInput({
        messages: new Set([imageMessage()]),
        visionModalityEnabled: true,
        unsupportedMediaPolicy: 'throw',
        renderMediaToLiteRtContent,
      }) as never
    )
    const user = userMessages(out)[0]
    expect(user).toBeDefined()
    expect(Array.isArray(user?.content)).toBe(true)
    const items = user?.content as LiteRtMessageContentItem[]
    // First a text item, then the image item.
    expect(items[0]).toEqual({ type: 'text', text: 'What is in this picture?' })
    expect(items[1]?.type).toBe('image')
    expect(items[1]).toEqual({ type: 'image', data: PNG_BYTES })
    expect(items[1]).not.toHaveProperty('path')
  })

  it('sends audio bytes without a path or data URI', async () => {
    const bytes = new Uint8Array([0, 1, 2, 255])
    const media = Media.userAttachment({
      id: 'audio-1',
      kind: 'audio',
      mimeType: 'audio/wav',
      filename: 'a.wav',
      reader: inMemoryMediaReader(bytes),
    })
    const parts = await renderMediaToLiteRtContent({
      media,
      nonce: 'audio-1',
      modalityEnabled: true,
      unsupportedMediaPolicy: 'throw',
      renderUntrustedContent: defaultRenderUntrustedContent,
      renderTrustedContent: defaultRenderTrustedContent,
    })
    expect(parts).toEqual([{ type: 'audio', data: bytes }])
    expect(parts[0]).not.toHaveProperty('path')
  })

  it('degrades to text via synthetic-description when vision is disabled (no leaked binary)', async () => {
    const out = await buildLiteRtConversationInput(
      baseInput({
        messages: new Set([imageMessage()]),
        visionModalityEnabled: false,
        unsupportedMediaPolicy: 'synthetic-description',
        renderMediaToLiteRtContent,
      }) as never
    )
    const user = userMessages(out)[0]
    const items = user?.content as LiteRtMessageContentItem[]
    expect(Array.isArray(items)).toBe(true)
    // No image item; both items are text, and the fallback mentions the file (synthetic description).
    expect(items.every((i) => i.type === 'text')).toBe(true)
    const joined = items.map((i) => (i.type === 'text' ? i.text : '')).join('\n')
    expect(joined).toContain('red.png')
    expect(joined).not.toMatch(/data:image/)
  })

  it("throws under policy 'throw' when the modality is disabled (documented failure path)", async () => {
    await expect(
      buildLiteRtConversationInput(
        baseInput({
          messages: new Set([imageMessage()]),
          visionModalityEnabled: false,
          unsupportedMediaPolicy: 'throw',
          renderMediaToLiteRtContent,
        }) as never
      )
    ).rejects.toThrow(/does not support media/i)
  })

  it('leaves a no-attachment message as a plain string content (text path unchanged)', async () => {
    const createdAt = dt('2026-01-01T12:00:00Z')
    const out = await buildLiteRtConversationInput(
      baseInput({
        messages: new Set([
          new Message({
            id: 'u-1',
            role: 'user',
            content: 'hello',
            createdAt,
            updatedAt: createdAt,
          }),
        ]),
        visionModalityEnabled: true,
        unsupportedMediaPolicy: 'throw',
        renderMediaToLiteRtContent,
      }) as never
    )
    const user = userMessages(out)[0]
    expect(typeof user?.content).toBe('string')
    expect(user?.content).toBe('hello')
  })

  it('leaves attachments untouched when the media renderer is NOT wired (back-compat)', async () => {
    // Omitting renderMediaToLiteRtContent → the legacy plain-string path, attachments ignored.
    const out = await buildLiteRtConversationInput(
      baseInput({
        messages: new Set([imageMessage()]),
        visionModalityEnabled: true,
        unsupportedMediaPolicy: 'throw',
        // renderMediaToLiteRtContent intentionally omitted
      }) as never
    )
    const user = userMessages(out)[0]
    expect(typeof user?.content).toBe('string')
    expect(user?.content).toBe('What is in this picture?')
  })
})
