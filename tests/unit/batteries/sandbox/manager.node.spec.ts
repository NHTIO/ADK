import { describe, expect, it, vi } from 'vitest'
import { createSandbox } from '../../../../src/batteries/sandbox/manager'
import type { DerivedRules, SandboxPolicy } from '../../../../src/batteries/sandbox/types'
import type { SandboxPolicyEnforcer } from '../../../../src/batteries/sandbox/contracts/policy_enforcer'

const policy = (
  overrides: Partial<SandboxPolicy['filesystem']> = {},
  network: SandboxPolicy['network'] = {}
): SandboxPolicy => ({ filesystem: { ...overrides }, network })
const rules = (patch: Partial<DerivedRules> = {}): DerivedRules => ({
  matcher: {
    platform: 'darwin',
    caseInsensitive: false,
    readGlobs: 'native',
    writeGlobs: 'native',
  },
  read: {
    denyOnly: [],
    allowWithinDeny: [],
    literalDenyOnly: [],
    literalAllowWithinDeny: [],
    credentialDenyOnly: [],
    ownAllowWithinDeny: [],
    unlistableDenyDirs: [],
  },
  write: { allowOnly: [], denyWithinAllow: [], literalAllowOnly: [], literalDenyWithinAllow: [] },
  mandatoryDeny: {
    form: 'glob',
    entries: [],
    literalEntries: [],
    allowGitConfig: false,
    searchDepth: 3,
  },
  filesystemDisabled: false,
  network: {
    disabled: false,
    allowedDomains: ['foo.com'],
    deniedDomains: [],
    strictAllowlist: true,
  },
  unknownKeys: [],
  undecidableGlobs: [],
  ...patch,
})
const make = (
  live: () => DerivedRules | undefined,
  disposed: () => boolean = () => false
): SandboxPolicyEnforcer => ({
  isSupported: () => true,
  checkDependencies: async () => ({ errors: [], warnings: [] }),
  effectivePolicy: live,
  run: async () => {
    if (disposed()) throw new Error('should not run')
    return {
      stdout: new ReadableStream(),
      stderr: new ReadableStream(),
      completed: Promise.resolve({ exitCode: 0, failed: false }),
    }
  },
  diagnosticsFor: () => [],
  dispose: async () => {},
})

const setup = async (baseline = rules()) => {
  let live = baseline
  const enforcer = make(() => live)
  const handle = await createSandbox({
    enforcer,
    policy: policy(
      {
        denyRead: baseline.read.denyOnly,
        allowRead: baseline.read.allowWithinDeny,
        allowWrite: baseline.write.allowOnly,
        denyWrite: baseline.write.denyWithinAllow,
      },
      {
        disabled: baseline.network.disabled,
        allowedDomains: baseline.network.allowedDomains,
        deniedDomains: baseline.network.deniedDomains,
      }
    ),
  })
  return {
    handle,
    baseline,
    set: (next: DerivedRules) => {
      live = next
    },
    enforcer,
  }
}

describe('sandbox manager', () => {
  it('checks credential, unlistable and own-read drift in both directions', async () => {
    const empty = rules()
    const variants = [
      {
        full: { ...empty, read: { ...empty.read, credentialDenyOnly: ['/x'] } },
        restrictive: true,
      },
      {
        full: { ...empty, read: { ...empty.read, unlistableDenyDirs: ['/x'] } },
        restrictive: true,
      },
      {
        full: { ...empty, read: { ...empty.read, ownAllowWithinDeny: ['/x'] } },
        restrictive: false,
      },
    ]
    for (const { full, restrictive } of variants) {
      for (const [baseline, live, widening] of [
        [empty, full, !restrictive],
        [full, empty, restrictive],
      ] as const) {
        const state = await setup(baseline)
        state.set(live)
        const run = state.handle.run({
          argv: ['true'],
          cwd: '/',
          policy: policy(),
          correlationId: 'read-fields',
        })
        if (widening) await expect(run).rejects.toThrow('sandbox drift detected')
        else await expect(run).resolves.toBeTruthy()
        await state.handle.dispose()
      }
    }
  })

  it.each([
    ['credential conflict', 'credentialDenyOnly', '/x/open', false, false],
    ['unlistable conflict', 'unlistableDenyDirs', '/x/open', false, false],
    ['disjoint exception', 'credentialDenyOnly', '/xy/open', false, true],
    ['credential own exception', 'credentialDenyOnly', '/x/open', true, true],
    ['unlistable own exception', 'unlistableDenyDirs', '/x/open', true, false],
    ['glob exception', 'credentialDenyOnly', '/other/*', false, false],
  ] as const)('checks admission for %s', async (_name, tier, exception, own, admitted) => {
    const empty = rules()
    const live = {
      ...empty,
      read: {
        ...empty.read,
        [tier]: ['/x'],
        allowWithinDeny: [exception],
        ownAllowWithinDeny: own ? [exception] : [],
      },
    }
    const state = await setup(live)
    try {
      const request = createSandbox({
        enforcer: state.enforcer,
        policy: policy(
          { denyRead: ['/x'], allowRead: [exception] },
          { allowedDomains: ['foo.com'] }
        ),
      })
      if (admitted) {
        const accepted = await request
        await accepted.dispose()
      } else {
        await expect(request).rejects.toThrow('conflicts with')
      }
    } finally {
      await state.handle.dispose()
    }
  })

  it('requires requested denies to cover credential and unlistable admission restrictions', async () => {
    const empty = rules()
    for (const read of [
      { ...empty.read, credentialDenyOnly: ['/x'] },
      { ...empty.read, unlistableDenyDirs: ['/x'] },
    ]) {
      const live = { ...empty, read }
      const state = await setup(live)
      await expect(
        createSandbox({
          enforcer: state.enforcer,
          policy: policy({}, { allowedDomains: ['foo.com'] }),
        })
      ).rejects.toThrow('conflicts with')
      const accepted = await createSandbox({
        enforcer: state.enforcer,
        policy: policy({ denyRead: ['/x'] }, { allowedDomains: ['foo.com'] }),
      })
      await accepted.dispose()
      await state.handle.dispose()
    }
  })

  it('detects removal and permits addition of ordinary read and write denies', async () => {
    const empty = rules()
    const populated = [
      { ...empty, read: { ...empty.read, denyOnly: ['/x'] } },
      { ...empty, write: { ...empty.write, denyWithinAllow: ['/x'] } },
    ]
    for (const full of populated) {
      const state = await setup(full)
      state.set(empty)
      await expect(
        state.handle.run({ argv: ['true'], cwd: '/', policy: policy(), correlationId: 'removed' })
      ).rejects.toThrow('sandbox drift detected')
      await state.handle.dispose()
      const narrower = await setup(empty)
      narrower.set(full)
      await expect(
        narrower.handle.run({ argv: ['true'], cwd: '/', policy: policy(), correlationId: 'added' })
      ).resolves.toBeTruthy()
      await narrower.handle.dispose()
    }
  })

  it('detects literal widening but permits narrowing in each list', async () => {
    const empty = rules()
    const changes: Array<{ populated: DerivedRules; restrictive: boolean }> = [
      {
        populated: { ...empty, read: { ...empty.read, literalDenyOnly: ['/x'] } },
        restrictive: true,
      },
      {
        populated: { ...empty, read: { ...empty.read, literalAllowWithinDeny: ['/x'] } },
        restrictive: false,
      },
      {
        populated: { ...empty, write: { ...empty.write, literalAllowOnly: ['/x'] } },
        restrictive: false,
      },
      {
        populated: { ...empty, write: { ...empty.write, literalDenyWithinAllow: ['/x'] } },
        restrictive: true,
      },
    ]
    for (const { populated, restrictive } of changes) {
      for (const [baseline, live, widening] of [
        [empty, populated, !restrictive],
        [populated, empty, restrictive],
      ] as const) {
        const state = await setup(baseline)
        state.set(live)
        const run = state.handle.run({
          argv: ['true'],
          cwd: '/',
          policy: policy(),
          correlationId: 'literal',
        })
        if (widening) await expect(run).rejects.toThrow('sandbox drift detected')
        else await expect(run).resolves.toBeTruthy()
        await state.handle.dispose()
      }
    }
  })

  it('requires requested ordinary denies to cover live literal denies on admission', async () => {
    const empty = rules()
    for (const axis of ['read', 'write'] as const) {
      const live =
        axis === 'read'
          ? { ...empty, read: { ...empty.read, literalDenyOnly: ['/x'] } }
          : { ...empty, write: { ...empty.write, literalDenyWithinAllow: ['/x'] } }
      const state = await setup(live)
      await expect(createSandbox({ enforcer: state.enforcer, policy: policy() })).rejects.toThrow(
        'conflicts with'
      )
      const requested = axis === 'read' ? { denyRead: ['/x'] } : { denyWrite: ['/x'] }
      const second = await createSandbox({
        enforcer: state.enforcer,
        policy: policy(requested, { allowedDomains: ['foo.com'] }),
      })
      await second.dispose()
      await state.handle.dispose()
    }
  })

  it('enforces first-writer-wins, all subset directions, and fails closed on undecidable globs', async () => {
    const { handle, baseline, enforcer } = await setup(
      rules({
        read: {
          denyOnly: ['/a', '/b'],
          allowWithinDeny: ['/a'],
          literalDenyOnly: [],
          literalAllowWithinDeny: [],
          credentialDenyOnly: [],
          ownAllowWithinDeny: [],
          unlistableDenyDirs: [],
        },
        write: {
          allowOnly: ['/w'],
          denyWithinAllow: ['/secret'],
          literalAllowOnly: [],
          literalDenyWithinAllow: [],
        },
        network: {
          disabled: false,
          allowedDomains: ['foo.com', 'bar.com'],
          deniedDomains: ['bad.com'],
          strictAllowlist: true,
        },
      })
    )
    const second = await createSandbox({
      enforcer,
      policy: policy(
        { denyRead: ['/a', '/b'], allowRead: ['/a'], allowWrite: ['/w'], denyWrite: ['/secret'] },
        { allowedDomains: ['foo.com'], deniedDomains: ['bad.com', 'other.com'] }
      ),
    })
    expect(second).toBeTruthy()
    await second.dispose()
    await expect(
      createSandbox({
        enforcer: make(() => baseline),
        policy: policy({ allowWrite: ['/outside'] }),
      })
    ).rejects.toThrow('conflicts with')
    await expect(
      createSandbox({
        enforcer: make(() => baseline),
        policy: policy({ denyRead: ['/a*'] }),
      })
    ).rejects.toThrow('conflicts with')
    await handle.dispose()
  })

  it('admits widening but detects live drift before invocation, including kill switches and unknown keys', async () => {
    const state = await setup(rules())
    const second = await createSandbox({
      enforcer: make(() => state.baseline),
      policy: policy({ allowRead: [] }),
    })
    expect(second).toBeTruthy()
    await second.dispose()
    state.set(rules({ filesystemDisabled: true }))
    await expect(
      state.handle.run({ argv: ['true'], cwd: '/', policy: policy(), correlationId: 'x' })
    ).rejects.toThrow('sandbox drift detected')
    await state.handle.dispose()
  })

  it("does not treat ['*'] as disabled and detects conservative domain drift", async () => {
    const first = await setup(
      rules({
        network: {
          disabled: false,
          allowedDomains: ['*'],
          deniedDomains: [],
          strictAllowlist: true,
        },
      })
    )
    expect(first.handle.effectivePolicy()?.network.disabled).toBe(false)
    first.set(
      rules({
        network: {
          disabled: false,
          allowedDomains: ['*', 'bar.com'],
          deniedDomains: [],
          strictAllowlist: true,
        },
      })
    )
    await expect(
      first.handle.run({ argv: ['true'], cwd: '/', policy: policy(), correlationId: 'x' })
    ).rejects.toThrow('sandbox drift detected')
    await first.handle.dispose()
  })

  it('distinguishes disabled network admission from restrictive foreign domains', async () => {
    const foreign = await setup(
      rules({
        network: {
          disabled: false,
          allowedDomains: ['*'],
          deniedDomains: [],
          strictAllowlist: true,
        },
      })
    )
    await expect(
      createSandbox({
        enforcer: make(() => foreign.baseline),
        policy: policy({}, { disabled: true }),
      })
    ).resolves.toBeTruthy()
    expect(foreign.handle.effectivePolicy()?.network.disabled).toBe(false)
    await foreign.handle.dispose()
  })

  it('mirrors caller cancellation into the enforcer signal and disposal aborts in-flight work', async () => {
    let received: AbortSignal | undefined
    let completed!: Promise<{ exitCode: number; failed: boolean }>
    let settle!: (value: { exitCode: number; failed: boolean }) => void
    const enforcer = make(() => rules())
    enforcer.run = async (op) => {
      received = op.signal
      completed = new Promise((resolve) => {
        settle = resolve
        op.signal?.addEventListener('abort', () => resolve({ exitCode: 1, failed: true }), {
          once: true,
        })
      })
      return { stdout: new ReadableStream(), stderr: new ReadableStream(), completed }
    }
    const handle = await createSandbox({ enforcer, policy: policy() })
    const caller = new AbortController()
    const run = await handle.run({
      argv: ['true'],
      cwd: '/',
      policy: policy(),
      correlationId: 'abort',
      signal: caller.signal,
    })
    expect(received).toBeTruthy()
    expect(received).not.toBe(caller.signal)
    caller.abort('caller cancelled')
    expect(received?.aborted).toBe(true)
    await expect(run.completed).resolves.toEqual({ exitCode: 1, failed: true })
    // The manager's own lifecycle controller also cancels work, rather than abandoning it.
    const second = await handle.run({
      argv: ['true'],
      cwd: '/',
      policy: policy(),
      correlationId: 'dispose',
    })
    await handle.dispose()
    expect(received?.aborted).toBe(true)
    settle({ exitCode: 1, failed: true })
    await expect(second.completed).resolves.toEqual({ exitCode: 1, failed: true })
  })

  it('removes the caller abort listener after a run completes', async () => {
    const enforcer = make(() => rules())
    const handle = await createSandbox({ enforcer, policy: policy() })
    const caller = new AbortController()
    const addListener = vi.spyOn(caller.signal, 'addEventListener')
    const removeListener = vi.spyOn(caller.signal, 'removeEventListener')

    const run = await handle.run({
      argv: ['true'],
      cwd: '/',
      policy: policy(),
      correlationId: 'listener-cleanup',
      signal: caller.signal,
    })
    await run.completed

    const forwardingListener = addListener.mock.calls.find(([type]) => type === 'abort')?.[1]
    expect(forwardingListener).toBeTypeOf('function')
    expect(removeListener).toHaveBeenCalledWith('abort', forwardingListener)
    await handle.dispose()
  })

  it('disposal invalidates epochs and adoption does not dispose the foreign enforcer', async () => {
    let disposed = false
    const owner = await setup()
    const foreign = make(
      () => owner.handle.effectivePolicy(),
      () => disposed
    )
    const adopted = await createSandbox({ enforcer: foreign, policy: policy() })
    await adopted.dispose()
    expect(disposed).toBe(false)
    expect(owner.handle.isEpochLive(owner.handle.epoch)).toBe(true)
    await owner.handle.dispose()
    expect(owner.handle.isEpochLive(owner.handle.epoch)).toBe(false)
  })
})
