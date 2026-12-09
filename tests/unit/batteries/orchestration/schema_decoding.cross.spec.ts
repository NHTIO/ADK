import { describe, expect, it } from 'vitest'
import { encode, validator } from '@nhtio/validation'
import { foldOps } from '../../../../src/batteries/orchestration/ops'
import { renderPlan } from '../../../../src/batteries/orchestration/render'
import {
  decodeOutputSchema,
  LegacyOutputSchemaError,
} from '../../../../src/batteries/orchestration/reason'
import type { PlanOp, RawPlanView } from '../../../../src/batteries/orchestration/types'

describe('output schema decoding', () => {
  it('rejects a schema string that is not data-only', () => {
    const flags = globalThis as typeof globalThis & { __adk_canary_output_54__?: boolean }
    delete flags.__adk_canary_output_54__
    const encoded = encode(
      validator.object({
        value: validator.string().custom((value) => {
          ;(globalThis as typeof flags).__adk_canary_output_54__ = true
          return value
        }),
      })
    )
    try {
      expect(() => decodeOutputSchema(encoded)).toThrow(LegacyOutputSchemaError)
      expect(() => decodeOutputSchema(encoded)).toThrow(/re-plan/)
      const node = {
        id: 'think',
        kind: 'reason',
        definition: { prompt: 'test', outputSchema: encoded },
      }
      const op = {
        op: 'add_node',
        opId: 'one',
        actorId: 'actor',
        lamport: 1,
        at: '',
        node,
      } as unknown as PlanOp
      expect(() => foldOps('p', [op])).toThrow(LegacyOutputSchemaError)
      const view = {
        planId: 'p',
        digest: 'hash',
        revision: 1,
        nodes: [node],
        edges: [],
        bounds: {},
      } as unknown as RawPlanView
      expect(() => renderPlan(view, { audience: 'model', view: 'as_planned' })).toThrow(
        LegacyOutputSchemaError
      )
      expect(flags.__adk_canary_output_54__).toBeUndefined()
    } finally {
      delete flags.__adk_canary_output_54__
    }
  })
})
