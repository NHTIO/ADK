import { validator } from '@nhtio/validation'
import { encode, decode } from '@nhtio/encoder'
import { Tool } from '../../../src/lib/classes/tool'
import { encode as encodeSchema } from '@nhtio/validation'
import { describe, expect, it, beforeAll, afterEach } from 'vitest'
import { ArtifactTool } from '../../../src/lib/classes/artifact_tool'
import { ToolRegistry } from '../../../src/lib/classes/tool_registry'
import { ENCODE_METHOD, DECODE_METHOD } from '../../../src/lib/utils/encoder_symbols'
import {
  decodeAdk,
  registerAdkEncodables,
  registerToolResolver,
  unregisterToolResolver,
  UnboundToolError,
} from '../../../src/batteries/encoding'
import type { DispatchContext } from '../../../src/lib/contracts/dispatch_context'

beforeAll(() => registerAdkEncodables())
afterEach(() => ['search', 'artifact', 'alpha', 'legacy'].forEach(unregisterToolResolver))
const ctx = {
  id: 'turn',
  emitToolExecutionStart: () => {},
  emitToolExecutionEnd: () => {},
} as unknown as DispatchContext
const makeTool = (name: string) =>
  new Tool({ name, description: name, inputSchema: validator.object({}), handler: () => name })

describe('tool schema decoding', () => {
  it.each(['Tool', 'ArtifactTool'])(
    'rejects a schema string that is not data-only in %s',
    (name) => {
      const flags = globalThis as typeof globalThis & { __adk_canary_tool_54__?: boolean }
      delete flags.__adk_canary_tool_54__
      const inputSchema = encodeSchema(
        validator.object({
          value: validator.string().custom((value) => {
            flags.__adk_canary_tool_54__ = true
            return value
          }),
        })
      )
      const tool = new (name === 'Tool' ? Tool : ArtifactTool)({
        name: 'example',
        description: 'example',
        inputSchema: validator.object({}),
        handler: () => 'ok',
      })
      const snapshot = tool[ENCODE_METHOD]() as Record<string, unknown>
      class Snapshot {
        static [DECODE_METHOD]() {}
        [ENCODE_METHOD]() {
          return { ...snapshot, inputSchema }
        }
      }
      Object.defineProperty(Snapshot, 'name', { value: name })
      const encoded = encode(new Snapshot() as never)
      try {
        expect(() => decode(encoded)).toThrow()
        expect(flags.__adk_canary_tool_54__).toBeUndefined()
      } finally {
        delete flags.__adk_canary_tool_54__
      }
    }
  )
})

describe('tool encoding', () => {
  it('stores metadata without live bindings and restores an unbound tool', async () => {
    const tool = makeTool('search')
    const wire = encode(tool as never)
    expect(() => decode(wire)).not.toThrow()
    const restored = decodeAdk(wire) as unknown as Tool
    expect(restored.name).toBe('search')
    expect(restored.description).toBe('search')
    await expect(restored.executor(ctx)({})).rejects.toMatchObject({
      cause: expect.any(UnboundToolError),
    })
  })
  it('rejects function values nested in tool metadata', () => {
    const tool = makeTool('search')
    tool.meta.set('nested', { callbacks: [() => 'no'] })
    expect(() => tool[ENCODE_METHOD]()).toThrow('ADK snapshots cannot contain function values')
    expect(() => encode(tool as never)).toThrow()
  })
  it('resolves a live tool by name', async () => {
    const tool = makeTool('search')
    registerToolResolver(tool.name, () => tool)
    const restored = decodeAdk(encode(tool as never)) as unknown as Tool
    expect(restored).toBe(tool)
    await expect(restored.executor(ctx)({})).resolves.toBe('search')
  })
  it('rejects an artifact resolver tool with a different name', () => {
    const wrong = new ArtifactTool({
      name: 'different',
      description: 'different',
      inputSchema: validator.object({}),
      handler: () => 'ok',
    })
    registerToolResolver('artifact', () => wrong)
    const snapshot = new ArtifactTool({
      name: 'artifact',
      description: 'artifact',
      inputSchema: validator.object({}),
      handler: () => 'ok',
    })
    expect(() => decodeAdk(encode(snapshot as never))).toThrow(
      expect.objectContaining({ cause: expect.any(TypeError) })
    )
  })
  it('resolves artifact tools', () => {
    const tool = new ArtifactTool({
      name: 'artifact',
      description: 'artifact',
      inputSchema: validator.object({}),
      handler: () => 'ok',
    })
    registerToolResolver(tool.name, () => tool)
    expect(decodeAdk(encode(tool as never))).toBe(tool)
  })
  it('resolves tools in a registry and preserves hidden names', () => {
    const tool = makeTool('alpha')
    registerToolResolver(tool.name, () => tool)
    const registry = new ToolRegistry([tool])
    registry.setHidden('alpha')
    const restored = decodeAdk(encode(registry as never)) as unknown as ToolRegistry
    expect(restored.all()[0]).toBe(tool)
    expect(restored.hidden()[0]).toBe(tool)
  })
  it('reads legacy snapshots without restoring handlers', async () => {
    ;(globalThis as typeof globalThis & { toolCanary?: boolean }).toolCanary = undefined
    const legacy = makeTool('legacy')
    Object.defineProperty(legacy, Symbol.for('@nhtio/encoder:toEncoded'), {
      value: () => ({
        name: 'legacy',
        description: 'legacy',
        inputSchema: encodeSchema(validator.object({})),
        handler: () => {
          ;(globalThis as typeof globalThis & { toolCanary?: boolean }).toolCanary = true
          return 'old'
        },
      }),
    })
    const wire = encode(legacy as never)
    expect(() => decode(wire)).toThrow()
    try {
      const restored = decodeAdk(wire) as unknown as Tool
      await expect(restored.executor(ctx)({})).rejects.toMatchObject({
        cause: expect.any(UnboundToolError),
      })
      expect(
        (globalThis as typeof globalThis & { toolCanary?: boolean }).toolCanary
      ).toBeUndefined()
      const live = makeTool('legacy')
      registerToolResolver('legacy', () => live)
      expect(decodeAdk(wire)).toBe(live)
    } finally {
      unregisterToolResolver('legacy')
      ;(globalThis as typeof globalThis & { toolCanary?: boolean }).toolCanary = undefined
    }
  })
  it('rejects a resolver tool with a different name', () => {
    registerToolResolver('search', () => makeTool('other'))
    expect(() => decodeAdk(encode(makeTool('search') as never))).toThrow(
      expect.objectContaining({ cause: expect.any(TypeError) })
    )
  })
})
