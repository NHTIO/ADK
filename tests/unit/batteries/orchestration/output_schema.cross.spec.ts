import { describe, expect, it } from 'vitest'
import { compileOutputSchema } from '../../../../src/batteries/orchestration/output_schema'

describe('declarative output schema', () => {
  it('validates nested values', () => {
    const schema = compileOutputSchema({
      type: 'object',
      fields: {
        name: { type: 'string', required: true, min: 2, pattern: '^[a-z]+$' },
        scores: { type: 'array', of: { type: 'integer', min: 0 } },
      },
    })
    expect(schema.validate({ name: 'alice', scores: [1, 2] }).error).toBeUndefined()
    expect(schema.validate({ name: 'A', scores: [-1] }).error).toBeDefined()
    expect(schema.validate({ extra: true }).error).toBeDefined()
  })
  it('does not treat required items as a minimum array length', () => {
    const schema = compileOutputSchema({
      type: 'array',
      of: { type: 'string', required: true },
    })
    expect(schema.validate([]).error).toBeUndefined()
    expect(schema.validate(['ok']).error).toBeUndefined()
    const minimum = compileOutputSchema({
      type: 'array',
      min: 1,
      of: { type: 'string', required: true },
    })
    expect(minimum.validate([]).error).toBeDefined()
  })
  it('includes the failing nested field path in errors', () => {
    expect(() =>
      compileOutputSchema({
        type: 'object',
        fields: {
          scores: { type: 'array', of: { type: 'number', min: 'bad' } },
        },
      })
    ).toThrow('outputSchema.fields.scores.of: Invalid bound')
  })
  it('accepts the documented regex subset with bounded adversarial execution', () => {
    const patterns = [
      '^\\d{4}$',
      '^[A-Z]{2}-\\d+$',
      '^[^@\\s]+@[^@\\s]+\\.[a-z]{2,24}$',
      '^\\d{3}-\\d{4}$',
      '^\\w{1,50}\\d+$',
      '^x\\d+$',
      '\\d{1,100}x',
    ]
    for (const pattern of patterns) {
      const schema = compileOutputSchema({ type: 'string', pattern })
      for (const input of [
        '9'.repeat(50_000),
        'a'.repeat(50_000),
        'A'.repeat(50_000),
        'x'.repeat(50_000),
        '_'.repeat(50_000),
        '-'.repeat(50_000),
        '.'.repeat(50_000),
        '\t'.repeat(50_000),
        ' '.repeat(50_000),
        '@'.repeat(50_000),
        `${'9'.repeat(50_000)}!`,
      ]) {
        const start = performance.now()
        schema.validate(input)
        // Allow scheduler delays under parallel load while still catching multi-second regressions.
        expect(performance.now() - start).toBeLessThan(500)
      }
    }
  })
  it('rejects unsafe regex constructs and oversized repeats', () => {
    for (const pattern of [
      '\\d+x',
      'a+b',
      '[a-z]+[0-9]+',
      '[A-Za-z ]+$',
      'x\\d+$',
      '(a+)+$',
      'a|b',
      '\\d+\\d*',
      '[a-z]+\\w+',
      'a{1,1000}',
      '^\\w+\\s*\\w+$',
      '\\w+\\s+\\w+',
      '[a-z]+ [a-z]+',
      '^\\S+\\s+\\S+$',
      '^.*x.*y$',
    ])
      expect(() => compileOutputSchema({ type: 'string', pattern })).toThrow()
  })
  it('rejects invalid definitions', () => {
    expect(() => compileOutputSchema({ type: 'string', custom: () => true })).toThrow()
    expect(() => compileOutputSchema({ type: 'string', pattern: '(a+)+$' })).toThrow()
    let deep: unknown = { type: 'boolean' }
    for (let i = 0; i < 8; i++) deep = { type: 'array', of: deep }
    expect(() => compileOutputSchema(deep)).toThrow()
    expect(() =>
      compileOutputSchema({
        type: 'object',
        fields: Object.fromEntries(
          Array.from({ length: 256 }, (_, i) => [String(i), { type: 'boolean' }])
        ),
      })
    ).toThrow()
  })
})
