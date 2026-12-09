import { describe, expect, it } from 'vitest'
import { InMemoryPlanStore } from '../../../../src/batteries/orchestration/in_memory'
import { LegacyOutputSchemaError } from '../../../../src/batteries/orchestration/reason'

describe('InMemoryPlanStore append atomicity', () => {
  it('does not retain ops when validation fails', async () => {
    const store = new InMemoryPlanStore()
    await store.createPlan('append-atomic')
    const before = await store.readOps('append-atomic')
    const malformed = {
      op: 'add_node',
      opId: 'legacy-op',
      actorId: 'test',
      lamport: 1,
      at: 'test',
      node: {
        id: 'legacy',
        kind: 'reason',
        definition: { prompt: 'test', outputSchema: 'old encoded schema' },
      },
    } as never
    await expect(store.appendOps('append-atomic', [malformed])).rejects.toBeInstanceOf(
      LegacyOutputSchemaError
    )
    expect(await store.readOps('append-atomic')).toEqual(before)
  })
})
