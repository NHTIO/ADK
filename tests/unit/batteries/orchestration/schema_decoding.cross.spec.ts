import { describe, expect, it } from 'vitest'
import { encode, validator } from '@nhtio/validation'
import { decodeOutputSchema } from '../../../../src/batteries/orchestration/reason'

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
      expect(() => decodeOutputSchema(encoded)).toThrow()
      expect(flags.__adk_canary_output_54__).toBeUndefined()
    } finally {
      delete flags.__adk_canary_output_54__
    }
  })
})
