import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { srtEnforcer } from '../../src/batteries/sandbox/node/srt_enforcer'
import {
  canUnshareUserNamespace,
  sandboxRuntimeGate,
  sandboxRuntimeGateReason,
} from '../_fixtures/sandbox_runtime'
import {
  createFsNode,
  primeGlobMatcher,
  derivedRulesFromSrt,
  DANGEROUS_FILES,
  DANGEROUS_DIRECTORIES,
  reproduceMandatoryDeny,
} from '../../src/batteries/sandbox/node/fs_node'
import type { SandboxPolicy } from '../../src/batteries/sandbox/types'
import type { SrtEnforcerOptions } from '../../src/batteries/sandbox/node/srt_enforcer'
type ExtraEnforcerOptions = Omit<SrtEnforcerOptions, 'policy'>

export { canUnshareUserNamespace, sandboxRuntimeGate, sandboxRuntimeGateReason }
export const RUN = process.env.TEST_SANDBOX_LIVE === '1' && sandboxRuntimeGate
export const root = resolve(process.cwd())
export const platform = process.platform === 'linux' ? 'linux' : 'darwin'

export async function tempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'nhtio-sandbox-live-'))
}
export async function disposeDir(path: string): Promise<void> {
  await rm(path, { recursive: true, force: true })
}
export async function makeFile(path: string, text = 'x'): Promise<void> {
  await mkdir(resolve(path, '..'), { recursive: true })
  await writeFile(path, text)
}

export async function makeEnforcer(
  policy: SandboxPolicy,
  /**
   * Extra {@link SrtEnforcerOptions} passthrough, e.g. `enableWeakerNestedSandbox`.
   *
   * @remarks
   * Opt-in flags stay explicit at the call site: a suite that needs a weaker sandbox boundary in
   * order to run at all (nested-userns hosts under `sudo`) must SAY so in its own source rather
   * than have the shared helper weaken every suite silently.
   */
  options?: ExtraEnforcerOptions
) {
  return srtEnforcer({ policy, ...options })
}

export async function run(
  enforcer: Awaited<ReturnType<typeof makeEnforcer>>,
  policy: SandboxPolicy,
  argv: string[],
  cwd = root
) {
  const id = `${crypto.randomUUID()}-live`
  const child = await enforcer.run({ argv, cwd, policy, correlationId: id })
  const read = async (s: ReadableStream<Uint8Array>) =>
    new TextDecoder().decode(await new Response(s).arrayBuffer())
  const [stdout, stderr, completed] = await Promise.all([
    read(child.stdout),
    read(child.stderr),
    child.completed,
  ])
  return {
    stdout,
    stderr,
    ...completed,
    diagnostics: enforcer.diagnosticsFor(id),
  }
}

/** Build the in-process view from the exact lists exposed by SRT. */
export async function nodeFor(
  _enforcer: Awaited<ReturnType<typeof makeEnforcer>>,
  policy: SandboxPolicy,
  mandatory: { entries: readonly string[]; literalEntries: readonly string[]; anchor?: string } = {
    entries: [],
    literalEntries: [],
  }
) {
  // Prefer the enforcer's OWN admission snapshot — that is the shipped code path, and building a
  // parallel one would test the harness rather than the battery.
  const derived = _enforcer.effectivePolicy()
  if (
    platform === 'darwin' &&
    mandatory.anchor === undefined &&
    mandatory.literalEntries.length > 0 &&
    derived?.mandatoryDeny.anchor
  ) {
    mandatory = { ...mandatory, anchor: resolve(mandatory.literalEntries[0], '..') }
  }
  if (derived) {
    // Compile the glob rules through upstream's matcher before the (synchronous) evaluator runs.
    await primeGlobMatcher([
      ...derived.read.denyOnly,
      ...derived.read.allowWithinDeny,
      ...derived.write.allowOnly,
      ...derived.write.denyWithinAllow,
      ...mandatory.entries,
    ])
    // The caller supplies the mandatory-deny reproduction for the live fixture's cwd.
    return createFsNode({
      ...derived,
      mandatoryDeny: {
        ...derived.mandatoryDeny,
        form: platform === 'linux' ? 'expanded-paths' : 'glob',
        entries: mandatory.entries,
        literalEntries: mandatory.literalEntries,
        anchor: mandatory.anchor,
        allowGitConfig: policy.filesystem.allowGitConfig ?? false,
        searchDepth: policy.filesystem.mandatoryDenySearchDepth ?? 3,
      },
    })
  }
  // Fallback: read the initialized singleton directly (never before initialization).
  const { SandboxManager } = (await import('@anthropic-ai/sandbox-runtime')) as any
  return createFsNode(
    derivedRulesFromSrt({
      platform,
      read: SandboxManager.getFsReadConfig(),
      write: SandboxManager.getFsWriteConfig(),
      filesystemDisabled: policy.filesystem.disabled,
      mandatoryDeny: {
        form: platform === 'linux' ? 'expanded-paths' : 'glob',
        entries: mandatory.entries,
        literalEntries: mandatory.literalEntries,
        anchor: mandatory.anchor,
        allowGitConfig: policy.filesystem.allowGitConfig ?? false,
        searchDepth: policy.filesystem.mandatoryDenySearchDepth ?? 3,
      },
      network: policy.network,
    })
  )
}

export function hasEffectivePolicy(enforcer: Awaited<ReturnType<typeof makeEnforcer>>): boolean {
  return enforcer.effectivePolicy() !== undefined
}

export function mandatoryNames(): string[] {
  return [...DANGEROUS_FILES, ...DANGEROUS_DIRECTORIES]
}
export function mandatoryFor(
  cwd: string,
  policy: SandboxPolicy
): { entries: string[]; literalEntries: string[]; anchor?: string } {
  if (platform === 'darwin')
    return reproduceMandatoryDeny({
      cwd,
      platform,
      allowGitConfig: policy.filesystem.allowGitConfig ?? false,
    })
  const names = mandatoryNames()
  // FORM DIFFERS BY PLATFORM, and getting it wrong makes the agreement test assert against a deny
  // set the real profile never installed:
  //  · macOS ships GLOBS the seatbelt profile matches natively — the cwd-resolved entry plus a
  //    `**/<name>` subtree pattern, which matches at ANY depth.
  //  · Linux ships CONCRETE PATHS discovered by a bounded `rg` scan
  //    (`linuxGetMandatoryDenyPaths` pushes `absolutePath`, never a bare name — verified in
  //    `linux-sandbox-utils.js:240-267`). A BARE `.bashrc` entry is therefore a FABRICATION: our
  //    evaluator treats it as an any-depth suffix match, which is stricter than the profile and
  //    contradicts the depth-bound the same suite asserts.
  // So on Linux the caller must supply the paths that actually EXIST, and the depth bound is a
  // property of what the scan found rather than of the rule form.
  const entries = names.map((name) => join(cwd, name))
  if (policy.filesystem.allowGitConfig === false)
    entries.push(join(cwd, '.git/hooks'), join(cwd, '.git/config'))
  return { entries, literalEntries: [] }
}
