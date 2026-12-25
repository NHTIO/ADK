import { homedir } from 'node:os'
import { basename, dirname, resolve } from 'node:path'
import { lstatSync, readlinkSync, realpathSync } from 'node:fs'
import type { DerivedRules } from '../types'

/**
 * Load upstream's own glob matcher.
 *
 * @remarks
 * Deep-imported rather than ported, so this evaluator CANNOT drift from the profile SRT actually
 * generates — a hand-copied `globToRegex` would make parity a maintenance promise instead of a
 * property. The specifier is deliberately PACKAGE-RELATIVE and resolved through the optional peer,
 * matching `escape.ts`'s deep import of `quote()`: an absolute path would resolve only on the
 * machine that wrote it and would fail at runtime for every consumer of the published package.
 *
 * @param importer - Imports a package-relative module; injectable for resolver tests.
 * @returns Upstream's `globToRegex`.
 */
export const loadGlobToRegex = async (
  importer: (location: string) => Promise<{ globToRegex?: unknown }> = (location) =>
    import(location)
): Promise<(glob: string) => string> => {
  const locations = [
    '@anthropic-ai/sandbox-runtime/dist/sandbox/sandbox-utils.js',
    '@anthropic-ai/sandbox-runtime/dist/sandbox/glob-pattern.js',
  ]
  for (const location of locations) {
    const mod = await importer(location)
    if (typeof mod.globToRegex === 'function') return mod.globToRegex as (glob: string) => string
  }
  throw new Error(
    `@anthropic-ai/sandbox-runtime does not export globToRegex from ${locations.join(' or ')}`
  )
}

/**
 * The in-process policy decision procedure.
 *
 * @remarks
 * BESPOKE POLICY CODE, not a thin wrapper: SRT exports rule LISTS
 * (`getFsReadConfig()`/`getFsWriteConfig()`) but **no authorization predicate**, so the decision is
 * ours to make and ours to get wrong. It backs the tools that run OUR code — `open_file*`,
 * `stage_file`, `save_media`, `list_directory` — where there is no untrusted binary between the check
 * and the `open()`, so applying the same derived rules in-process is the same path without a
 * subprocess rather than a weaker one.
 *
 * The residuals are real and unmitigated: a TOCTOU race between check and open, and any bug in this
 * evaluator. There is no OS backstop on this path — SRT restricts spawned children only. The
 * compensating controls are the mandatory gate and a narrow `writeRoot`.
 */
export type FsNode = {
  /** Reads default to allow; an allowance inside a deny reopens it unless a more specific deny applies. */
  canRead(path: string): boolean
  /** Whether a write to `path` is permitted. Writes default to DENY; `denyWrite` wins inside `allowWrite`, and the mandatory-deny set applies on top. */
  canWrite(path: string): boolean
}

const under = (path: string, rule: string): boolean =>
  rule === '/' ? path.startsWith('/') : path === rule || path.startsWith(`${rule}/`)
/**
 * Compiled-glob cache, keyed by polarity and compiled pattern.
 *
 * @remarks
 * `canRead`/`canWrite` are synchronous and run per path, so upstream's matcher is compiled once per
 * rule by {@link primeGlobMatcher} and read from here. A rule whose regex does not COMPILE is stored
 * as `null` and fails closed — that is `undecidableGlobs`' real producer (`[z-a]` → *"Range out of
 * order in character class"*).
 */
const globCache = new Map<string, RegExp | null>()

/**
 * Resolve the upstream restrictive compiler when it is exported.
 * @param importer - Imports an upstream module.
 * @returns The restrictive compiler exported by the installed runtime.
 */
export const loadDenyGlobRegex = async (
  importer: (location: string) => Promise<{ globToRegex?: unknown; denyGlobRegex?: unknown }> = (
    location
  ) => import(location)
): Promise<(glob: string) => string> => {
  const locations = [
    '@anthropic-ai/sandbox-runtime/dist/sandbox/sandbox-utils.js',
    '@anthropic-ai/sandbox-runtime/dist/sandbox/glob-pattern.js',
  ]
  for (const location of locations) {
    const mod = await importer(location)
    if (typeof mod.denyGlobRegex === 'function')
      return mod.denyGlobRegex as (glob: string) => string
  }
  throw new Error(
    `@anthropic-ai/sandbox-runtime does not export denyGlobRegex from ${locations.join(' or ')}`
  )
}

/**
 * Compile every glob-bearing rule through upstream's own `globToRegex`.
 *
 * @remarks
 * MUST be awaited before the evaluator is consulted, because the deep import is async while the
 * evaluator is not. {@link srtEnforcer} does this for every rule in the derived lists immediately
 * after capturing them — NOT {@link createFsNode}, which is synchronous and therefore cannot. An
 * earlier comment here named `createFsNode`, which was simply false: nothing primed, so the
 * synchronous fallback was the only path production ever took.
 *
 * @param rules - Raw rule strings from the derived lists.
 * @param subtreeDenies - Whether the upstream profile extends deny globs to descendants.
 */
export const primeGlobMatcher = async (
  rules: Iterable<string>,
  subtreeDenies = true
): Promise<void> => {
  const globToRegex = await loadGlobToRegex()
  const denyGlobRegex = subtreeDenies ? await loadDenyGlobRegex() : undefined
  for (const raw of rules) {
    if (!containsGlobChars(raw)) continue
    const entry = resolvePolicyRule(raw)
    const patterns = entry.glob ? new Set([raw, entry.pattern]) : new Set([raw])
    for (const rule of patterns)
      for (const polarity of ['restrictive', 'permissive'] as const) {
        const key = `${polarity}:${rule}`
        const pattern =
          polarity === 'restrictive' && subtreeDenies && rule.endsWith('/**')
            ? rule.slice(0, -3)
            : rule
        try {
          const source =
            polarity === 'restrictive' && denyGlobRegex
              ? denyGlobRegex(pattern)
              : globToRegex(pattern)
          globCache.set(key, compileGlobFallback(pattern) ? new RegExp(source) : null)
        } catch {
          globCache.set(key, null)
        }
      }
  }
}

/**
 * Synchronous fallback translation, used only when a rule was never primed.
 *
 * @remarks
 * REPLICATES UPSTREAM'S REPLACEMENT ORDER, WHICH IS THE WHOLE DIFFICULTY. The order is
 * load-bearing: escape the regex specials, then substitute the `**` + separator form via a
 * PLACEHOLDER, then bare `**`, then `*`, then `?`, and only then restore the placeholders. Expanding
 * bare `**` first is what broke the previous implementation — the subtree form then requires a
 * separator and stops matching zero directories, silently disabling every subtree deny.
 *
 * This exists so an unprimed rule is evaluated CORRECTLY rather than failing closed on a legitimate
 * path: `createFsNode` is synchronous by contract (it is consulted per path) while the upstream
 * import is async, so a caller that has not primed would otherwise get a boundary that refuses
 * everything glob-shaped. {@link primeGlobMatcher} remains preferred — it uses upstream's own
 * function, so it cannot drift at all — and the parity test pins the two against each other.
 *
 * @param rule - A glob-bearing rule.
 * @returns The compiled pattern, or `null` when the pattern does not compile.
 */
const compileGlobFallback = (rule: string): RegExp | null => {
  // Placeholders are chosen to be un-forgeable rather than merely unlikely. NUL cannot appear in a
  // POSIX path, and a NUL-bearing rule is refused outright below rather than trusted. Built via
  // fromCharCode so this source file holds no raw control characters.
  //
  // ONE DELIBERATE DIVERGENCE FROM UPSTREAM, and it is upstream's bug rather than a parity gap we
  // can close: `globToRegex` uses PRINTABLE sentinels (`__GLOBSTAR__`), so a rule whose literal text
  // contains one collides — verified, `globToRegex('__GLOBSTAR__')` returns `^.*$`, a rule that
  // matches EVERY path. Reproducing that would mean turning a narrow rule into an allow-everything
  // (or deny-everything) pattern, so this fallback matches such a rule literally instead. The
  // divergence is unreachable in practice: these sentinels do not appear in SRT's own derived lists
  // or in the mandatory-deny set, so it can only surface for a hand-written policy entry containing
  // that exact text. Stated rather than hidden, because the agreement test's whole premise is that
  // the two evaluators agree.
  const nul = String.fromCharCode(0)
  if (rule.includes(nul)) return null
  const DOUBLE_SEP = `${nul}S${nul}`
  const DOUBLE = `${nul}D${nul}`
  try {
    const source = rule
      // Upstream's exact escape set — NOT a superset. It deliberately leaves `* ? [ ]` alone (they
      // are glob syntax) and does NOT escape `-`; escaping more here would make a literal `-` in a
      // character class behave differently from the profile.
      .replace(/[.^$+{}()|\\]/g, '\\$&')
      // Escape an UNCLOSED `[` so it matches literally, exactly as upstream does. Without this a
      // rule like `/x/[` compiles upstream (to a literal match) but throws here, and the polarity
      // fail-closed would then deny a path the real profile permits — stricter than the sandbox,
      // which the agreement test correctly rejects.
      .replace(/\[([^\]]*?)$/g, '\\[$1')
      .split('**/')
      .join(DOUBLE_SEP)
      .split('**')
      .join(DOUBLE)
      .split('*')
      .join('[^/]*')
      .split('?')
      .join('[^/]')
      .split(DOUBLE_SEP)
      .join('(?:.*/)?')
      .split(DOUBLE)
      .join('.*')
    return new RegExp(`^${source}$`)
  } catch {
    return null
  }
}

const containsGlobChars = (rule: string): boolean =>
  rule.includes('*') || rule.includes('?') || rule.includes('[') || rule.includes(']')

/** Resolve a path as the evaluator resolves candidate filesystem paths.
 * @param value - Path to resolve.
 * @returns Canonical absolute path, including unresolved suffixes.
 * @throws If a path cannot be inspected or exceeds the symlink limit.
 */
const canonical = (value: string): string => {
  let pending = resolve(value)
  const suffix: string[] = []
  let links = 0
  for (;;) {
    try {
      const info = lstatSync(pending)
      if (info.isSymbolicLink()) {
        if (++links > 40) throw new Error('Too many symbolic links')
        pending = resolve(dirname(pending), readlinkSync(pending))
        continue
      }
      return resolve(realpathSync(pending), ...suffix).replaceAll('\\', '/')
    } catch (error) {
      if (typeof error !== 'object' || error === null || !('code' in error)) throw error
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error
      const parent = dirname(pending)
      if (parent === pending) throw error
      suffix.unshift(basename(pending))
      pending = parent
    }
  }
}

/** Resolve the longest usable rule prefix while retaining inaccessible suffixes.
 * @param value - Absolute or relative policy path.
 * @returns The best resolved spelling and the original absolute spelling.
 */
const ruleSpellings = (value: string): string[] => {
  const original = resolve(value).replaceAll('\\', '/')
  let prefix = original
  const suffix: string[] = []
  for (;;) {
    try {
      return [...new Set([resolve(canonical(prefix), ...suffix), original])]
    } catch {
      const parent = dirname(prefix)
      if (parent === prefix) return [original]
      suffix.unshift(basename(prefix))
      prefix = parent
    }
  }
}

/** Resolve a raw policy spelling without interpreting the cwd or home as glob syntax.
 * @param raw - Rule as supplied by the policy.
 * @param literal - Whether the list explicitly treats this rule as a literal.
 * @param polarity - Whether resolving a link may broaden an allowance.
 * @returns A resolved literal or a glob anchored at a resolved directory.
 */
const resolvePolicyRule = (
  raw: string,
  literal = false,
  polarity: RuleListPolarity = 'restrictive'
): { glob: false; path: string } | { glob: true; anchor: string; pattern: string } => {
  const resolveRulePath = (value: string): string => {
    const original = resolve(value).replaceAll('\\', '/')
    if (polarity === 'restrictive') return ruleSpellings(original)[0]
    let real: string
    try {
      real = realpathSync(original).replaceAll('\\', '/')
    } catch (error) {
      if (typeof error !== 'object' || error === null || !('code' in error)) throw error
      return original
    }
    if (original === real) return real
    const systemAlias = original.startsWith('/tmp/') || original.startsWith('/var/')
    const equivalent = systemAlias ? `/private${original}` : original
    if (real === equivalent || real.startsWith(`${original}/`) || real.startsWith(`${equivalent}/`))
      return real
    return original
  }
  const expand = (value: string): string =>
    value === '~' ? homedir() : value.startsWith('~/') ? `${homedir()}/${value.slice(2)}` : value
  const spelling = !literal && raw.endsWith('/**') ? raw.slice(0, -3) || '/' : raw
  if (literal || !containsGlobChars(spelling))
    return { glob: false, path: resolveRulePath(expand(spelling)) }
  const first = spelling.search(/[*?\[\]]/)
  const slash = spelling.lastIndexOf('/', first)
  const base = slash < 0 ? '.' : slash === 0 ? '/' : spelling.slice(0, slash)
  return {
    glob: true,
    anchor: resolveRulePath(expand(base)),
    pattern: slash < 0 ? `/${spelling}` : spelling.slice(slash),
  }
}

/**
 * Match one path against one rule.
 *
 * @remarks
 * A literal rule is a prefix match. A glob rule is matched by UPSTREAM'S OWN compiled pattern,
 * never by a local translation. A hand-rolled port was wrong in a way that silently disabled the
 * subtree denies entirely: it expanded the double-star before the double-star-slash form, which
 * produced a pattern requiring exactly one intermediate segment and therefore matched NOTHING,
 * where upstream's equivalent makes the directory prefix optional and matches at any depth. That is
 * the replacement-ORDER trap the plan documents, and it is why the rule is to deep-import the
 * matcher rather than reimplement it: a port makes parity a promise, an import makes it a property.
 * An uncompilable rule fails CLOSED - a rule we cannot evaluate is one we must refuse to permit
 * around.
 *
 * FAIL-CLOSED IS NOT ONE VALUE — IT DEPENDS ON THE AXIS, and a blanket answer is wrong half the
 * time. On a RESTRICTIVE list (`denyOnly`, `denyWithinAllow`, `mandatoryDeny`) an unusable rule must
 * count as MATCHING, so the path is refused. On a PERMISSIVE list (`allowWithinDeny`, `allowOnly`)
 * the same `true` would GRANT access on a rule we cannot evaluate — fail-open, the inverse of the
 * intent — so it must count as NOT matching. Hence the explicit `polarity`.
 *
 * @param path - Canonicalised absolute path.
 * @param rule - A literal prefix or a glob from the derived lists.
 * @param polarity - Which direction an unusable rule must fail in.
 * @returns `true` when the rule covers the path.
 */
const matches = (path: string, rule: string, polarity: RuleListPolarity): boolean => {
  if (polarity === 'restrictive' && under(path, rule)) return true
  if (!containsGlobChars(rule)) return under(path, rule)
  const key = `${polarity}:${rule}`
  let compiled = globCache.get(key)
  if (compiled === undefined) {
    const pattern = polarity === 'restrictive' && rule.endsWith('/**') ? rule.slice(0, -3) : rule
    compiled = compileGlobFallback(pattern)
    if (compiled && polarity === 'restrictive')
      compiled = new RegExp(`${compiled.source.slice(0, -1)}(/.*)?$`)
    globCache.set(key, compiled)
  }
  // Uncompilable (e.g. the out-of-order class `[z-a]`): refuse on a deny list, do not grant on an
  // allow list. A rule we cannot evaluate is one we must refuse to permit around.
  if (compiled === null) return polarity === 'restrictive'
  return compiled.test(path)
}

/** Which way an unevaluable rule must fail. See {@link matches}. */
type RuleListPolarity = 'restrictive' | 'permissive'
const listMatch = (path: string, rules: readonly string[], polarity: RuleListPolarity): boolean =>
  rules.some((rule) => matches(path, rule, polarity))

/**
 * In-process counterpart of SRT's two derived restriction lists.
 * @param rules - Restriction rules used to evaluate filesystem access.
 * @returns An in-process filesystem policy evaluator.
 */
export const createFsNode = (rules: DerivedRules): FsNode => {
  const policyMatch = (
    path: string,
    raw: string,
    polarity: RuleListPolarity,
    literal = false
  ): boolean => {
    const entry = resolvePolicyRule(raw, literal, polarity)
    const spelling = resolvePolicyRule(raw, literal, 'permissive')
    if (!entry.glob) {
      return (
        under(path, entry.path) ||
        (polarity === 'restrictive' && !spelling.glob && under(path, spelling.path))
      )
    }
    const anchors =
      polarity === 'restrictive' && spelling.glob
        ? [...new Set([entry.anchor, spelling.anchor])]
        : [entry.anchor]
    return anchors.some((anchor) => {
      if (!under(path, anchor)) return false
      const relative = anchor === '/' ? (path === '/' ? '' : path) : path.slice(anchor.length)
      return matches(relative, entry.pattern, polarity)
    })
  }
  const literalMatch = (path: string, entries: readonly string[]): boolean =>
    entries.some((entry) => ruleSpellings(entry).some((spelling) => under(path, spelling)))
  const policyLiteralMatch = (
    path: string,
    entries: readonly string[],
    polarity: RuleListPolarity
  ): boolean => entries.some((entry) => policyMatch(path, entry, polarity, true))
  const mandatory = (path: string): boolean => {
    if (rules.filesystemDisabled) return false
    if (rules.mandatoryDeny.form === 'glob') {
      if (literalMatch(path, rules.mandatoryDeny.literalEntries)) return true
      const anchors = rules.mandatoryDeny.anchor ? ruleSpellings(rules.mandatoryDeny.anchor) : ['']
      return anchors.some((anchor) => {
        if (anchor && !under(path, anchor)) return false
        const candidate = anchor ? path.slice(anchor.length).replace(/^\//, '') : path
        return listMatch(candidate, rules.mandatoryDeny.entries, 'restrictive')
      })
    }
    return [...rules.mandatoryDeny.entries, ...rules.mandatoryDeny.literalEntries].some((entry) => {
      const lowerEntry = entry.toLowerCase()
      if (DANGEROUS_FILES.some((file) => file === lowerEntry))
        return path.toLowerCase().endsWith(`/${lowerEntry}`) || path.toLowerCase() === lowerEntry
      if (lowerEntry === '.git/hooks' || lowerEntry === '.git/config') {
        const suffix = entry
        return path.includes(`/${suffix}/`) || path.endsWith(`/${suffix}`)
      }
      const foldedPath = path.toLowerCase()
      return under(foldedPath, lowerEntry)
    })
  }
  const evaluator: FsNode = {
    canRead: (raw) => {
      if (rules.filesystemDisabled) return true
      let path: string
      try {
        path = canonical(raw)
      } catch {
        return false
      }
      if (policyLiteralMatch(path, rules.read.unlistableDenyDirs, 'restrictive')) return false
      const denies = [
        ...rules.read.denyOnly.map((rule) => ({
          rule,
          literal: false,
          credential: rules.read.credentialDenyOnly.includes(rule),
        })),
        ...rules.read.literalDenyOnly.map((rule) => ({ rule, literal: true, credential: false })),
        ...rules.read.credentialDenyOnly
          .filter((rule) => !rules.read.denyOnly.includes(rule))
          .map((rule) => ({ rule, literal: false, credential: true })),
      ]
      const allows = [
        ...rules.read.allowWithinDeny.map((rule) => ({ rule, literal: false })),
        ...rules.read.literalAllowWithinDeny.map((rule) => ({ rule, literal: true })),
      ]
      const own = rules.read.ownAllowWithinDeny.map((rule) => ({ rule, literal: true }))
      const match = (
        entry: { rule: string; literal: boolean },
        value: string,
        polarity: RuleListPolarity
      ): boolean => policyMatch(value, entry.rule, polarity, entry.literal)
      const sample = (
        entry: { rule: string; literal: boolean },
        polarity: RuleListPolarity
      ): string => {
        const resolved = resolvePolicyRule(entry.rule, entry.literal, polarity)
        return resolved.glob
          ? `${resolved.anchor === '/' ? '' : resolved.anchor}${resolved.pattern.replace(/\[[^\]]*\]|[*?]+/g, 'x')}`
          : resolved.path
      }
      const matching = denies.filter((entry) => match(entry, path, 'restrictive'))
      if (matching.length === 0) return true
      if (!allows.some((entry) => match(entry, path, 'permissive'))) return false
      return matching.every((deny) => {
        const glob = resolvePolicyRule(deny.rule, deny.literal, 'restrictive').glob
        if (deny.credential)
          return own.some(
            (allow) =>
              match(allow, path, 'permissive') &&
              match(deny, sample(allow, 'permissive'), 'restrictive')
          )
        if (glob)
          return allows.some(
            (allow) =>
              match(allow, path, 'permissive') &&
              match(deny, sample(allow, 'permissive'), 'restrictive')
          )
        return !allows.some(
          (allow) =>
            !resolvePolicyRule(allow.rule, allow.literal, 'permissive').glob &&
            under(sample(deny, 'restrictive'), sample(allow, 'permissive')) &&
            sample(deny, 'restrictive') !== sample(allow, 'permissive')
        )
      })
    },
    canWrite: (raw) => {
      if (rules.filesystemDisabled) return true
      let path: string
      try {
        path = canonical(raw)
      } catch {
        return false
      }
      if (
        (!rules.write.allowOnly.some((rule) => policyMatch(path, rule, 'permissive')) &&
          !policyLiteralMatch(path, rules.write.literalAllowOnly, 'permissive')) ||
        rules.write.denyWithinAllow.some((rule) => policyMatch(path, rule, 'restrictive')) ||
        policyLiteralMatch(path, rules.write.literalDenyWithinAllow, 'restrictive')
      )
        return false
      return !mandatory(path)
    },
  }
  return evaluator
}

/**
 * Construct a derived snapshot from the shapes returned by SRT.
 * @param input - SRT-derived settings used to reproduce the effective rules.
 * @param input.platform - Operating system whose SRT rules are being reproduced.
 * @param input.read - Read-access restrictions from the sandbox profile.
 * @param input.read.denyOnly - Paths denied for reads unless explicitly allowed.
 * @param input.read.allowWithinDeny - Paths permitted within otherwise denied read locations.
 * @param input.read.literalDenyOnly - Literal paths denied for reads.
 * @param input.read.literalAllowWithinDeny - Literal read exceptions.
 * @param input.read.credentialDenyOnly - Credential paths that ordinary allows cannot reopen.
 * @param input.read.ownAllowWithinDeny - Library-owned credential exceptions.
 * @param input.read.unlistableDenyDirs - Denied directories with incomplete expansion.
 * @param input.write - Write-access restrictions from the sandbox profile.
 * @param input.write.allowOnly - Paths permitted for writes.
 * @param input.write.denyWithinAllow - Paths denied within otherwise writable locations.
 * @param input.write.literalAllowOnly - Literal paths permitted for writes.
 * @param input.write.literalDenyWithinAllow - Literal write exceptions.
 * @param input.filesystemDisabled - Whether filesystem access is disabled.
 * @param input.network - Network-access restrictions from the sandbox profile.
 * @param input.network.disabled - Whether network access is disabled.
 * @param input.network.allowedDomains - Network domains permitted by the profile.
 * @param input.network.deniedDomains - Network domains blocked by the profile.
 * @param input.mandatoryDeny - Additional paths denied by the platform policy.
 * @param input.mandatoryDeny.form - Shape of the mandatory-deny configuration.
 * @param input.mandatoryDeny.entries - Patterns to deny regardless of ordinary rules.
 * @param input.mandatoryDeny.literalEntries - Literal paths to deny.
 * @param input.mandatoryDeny.anchor - Literal anchor for relative patterns.
 * @param input.mandatoryDeny.allowGitConfig - Whether Git configuration remains accessible.
 * @param input.mandatoryDeny.searchDepth - Maximum depth used when reproducing search restrictions.
 * @param input.mandatoryDeny.dotGitWasDirectory - Whether the workspace Git metadata was a directory.
 * @returns The normalized derived policy snapshot.
 */
export const derivedRulesFromSrt = (input: {
  platform: 'darwin' | 'linux'
  read: {
    denyOnly: readonly string[]
    allowWithinDeny?: readonly string[]
    literalDenyOnly?: readonly string[]
    literalAllowWithinDeny?: readonly string[]
    credentialDenyOnly?: readonly string[]
    ownAllowWithinDeny?: readonly string[]
    unlistableDenyDirs?: readonly string[]
  }
  write: {
    allowOnly: readonly string[]
    denyWithinAllow: readonly string[]
    literalAllowOnly?: readonly string[]
    literalDenyWithinAllow?: readonly string[]
  }
  filesystemDisabled?: boolean
  network?: {
    /** OURS, not upstream's: `true` only when WE constructed the session in disabled mode. */
    disabled?: boolean
    allowedDomains?: readonly string[]
    deniedDomains?: readonly string[]
  }
  mandatoryDeny?: {
    form: 'glob' | 'expanded-paths'
    entries: readonly string[]
    literalEntries: readonly string[]
    anchor?: string
    allowGitConfig: boolean
    searchDepth: number
    dotGitWasDirectory?: boolean
  }
}): DerivedRules => ({
  matcher: {
    platform: input.platform,
    caseInsensitive: input.platform === 'linux',
    readGlobs: input.platform === 'linux' ? 'expanded' : 'native',
    writeGlobs: input.platform === 'linux' ? 'dropped' : 'native',
  },
  read: {
    denyOnly: [...input.read.denyOnly],
    allowWithinDeny: [...(input.read.allowWithinDeny ?? [])],
    literalDenyOnly: [...(input.read.literalDenyOnly ?? [])],
    literalAllowWithinDeny: [...(input.read.literalAllowWithinDeny ?? [])],
    credentialDenyOnly: [...(input.read.credentialDenyOnly ?? [])],
    ownAllowWithinDeny: [...(input.read.ownAllowWithinDeny ?? [])],
    unlistableDenyDirs: [...(input.read.unlistableDenyDirs ?? [])],
  },
  write: {
    allowOnly: [...input.write.allowOnly],
    denyWithinAllow: [...input.write.denyWithinAllow],
    literalAllowOnly: [...(input.write.literalAllowOnly ?? [])],
    literalDenyWithinAllow: [...(input.write.literalDenyWithinAllow ?? [])],
  },
  mandatoryDeny: input.mandatoryDeny ?? {
    form: input.platform === 'linux' ? 'expanded-paths' : 'glob',
    entries: [],
    literalEntries: [],
    allowGitConfig: false,
    searchDepth: 3,
  },
  filesystemDisabled: input.filesystemDisabled ?? false,
  network: {
    // PROVENANCE IS PER MODE, and this field must NOT be hardcoded. It is OURS — upstream has no such
    // flag — and it records *"we were constructed in disabled mode"*:
    //   · WE INITIALIZED ⇒ the constructing ADK policy's value. Pinning it to `false` here silently
    //     disables the drift SKIP branch, so a handle built in disabled mode would have its domain
    //     axes compared against `['*']` instead of being skipped-and-logged.
    //   · WE ADOPTED ⇒ always `false`, because we were not constructed at all. The caller passes
    //     `false` explicitly in that mode; a foreign `['*']` is an ordinary allow-everything list.
    disabled: input.network?.disabled ?? false,
    allowedDomains: [...(input.network?.allowedDomains ?? [])],
    deniedDomains: [...(input.network?.deniedDomains ?? [])],
    strictAllowlist: true,
  },
  unknownKeys: [],
  undecidableGlobs: [],
})

/** The exact upstream dangerous file names, retained for parity tests. */
export const DANGEROUS_FILES = [
  '.gitconfig',
  '.gitmodules',
  '.bashrc',
  '.bash_profile',
  '.zshrc',
  '.zprofile',
  '.profile',
  '.ripgreprc',
  '.mcp.json',
] as const
/**
 * Directories SRT mandatory-denies, reproduced from upstream.
 *
 * @remarks
 * `.git` is deliberately ABSENT: upstream filters it out of its own list and handles it separately,
 * because the rules differ per platform and per `.git` being a directory rather than a worktree file.
 * Reproducing it here would deny what the profile permits.
 */
export const DANGEROUS_DIRECTORIES = [
  '.vscode',
  '.idea',
  '.claude/commands',
  '.claude/agents',
] as const

/**
 * Reproduce SRT's profile-injected mandatory-deny set for the CURRENT platform.
 *
 * @remarks
 * THIS IS OUR REPRODUCTION, NOT SRT'S OUTPUT, and the distinction bounds what any check built on it
 * can prove. The set is injected at profile generation: Linux's helper is not exported, and macOS
 * exposes either a pattern or an entry helper only through its internal module. The entries are
 * re-derived here with the same lists upstream
 * uses — which is why the constant-parity test diffs those lists directly, and why a drift check over
 * this axis proves only "our inputs did not change", never "our reproduction still matches SRT".
 *
 * Without it the in-process evaluator has NO mandatory denies at all, and `save_media` writes
 * `.bashrc` or `.mcp.json` where the spawned shell is refused — the "one boundary, two answers"
 * failure this reproduction exists to prevent.
 *
 * FORM DIFFERS BY PLATFORM and the two are not comparable:
 *  · macOS emits GLOBS the seatbelt profile matches natively — each name resolved against the cwd
 *    plus a the subtree form subtree pattern, so it matches at any depth.
 *  · Linux emits CONCRETE PATHS from a bounded `rg` scan, so it is point-in-time and depth-limited;
 *    a file created afterwards, or nested deeper than `mandatoryDenySearchDepth`, is NOT covered
 *    there. We reproduce the cwd-rooted entries; the scan's discoveries are the profile's own.
 *
 * `.git/hooks` and `.git/config` are PLATFORM-CONDITIONAL: macOS pushes `hooks` unconditionally and
 * `config` unless `allowGitConfig`, while Linux pushes neither for the workspace root unless `.git`
 * is a real DIRECTORY (in a worktree it is a file, and denying it would break bwrap).
 *
 * @param options - The cwd the profile was built against, and the inputs that change the set.
 * @param options.cwd - The cwd used for this operation.
 * @param options.allowGitConfig - Whether Git configuration remains accessible.
 * @param options.platform - Operating system whose SRT rules are being reproduced.
 * @param options.dotGitIsDirectory - Whether the workspace `.git` entry is a directory.
 * @returns Literal paths and glob patterns for the selected layout.
 */
export const reproduceMandatoryDeny = (options: {
  cwd: string
  allowGitConfig: boolean
  platform?: 'darwin' | 'linux'
  dotGitIsDirectory?: boolean
}): { entries: string[]; literalEntries: string[]; anchor?: string } => {
  const platform = options.platform ?? (process.platform === 'linux' ? 'linux' : 'darwin')
  const entries: string[] = []
  const literalEntries: string[] = []
  // FILES: the cwd-resolved path, plus a bare a subtree subtree glob on macOS.
  for (const name of DANGEROUS_FILES) {
    literalEntries.push(resolve(options.cwd, name))
    if (platform === 'darwin') entries.push(`**/${name}`)
  }
  // DIRECTORIES: upstream's subtree glob ends in `/**` — the directory's CONTENTS, not the directory
  // name. Emitting a bare `**/.vscode` (as an earlier revision did) fails to cover anything inside it
  // while adding an entry upstream never had, so the reproduction was both over- and under-inclusive.
  for (const name of DANGEROUS_DIRECTORIES) {
    literalEntries.push(resolve(options.cwd, name))
    if (platform === 'darwin') entries.push(`**/${name}/**`)
  }
  // `.git/hooks` is denied unconditionally; `.git/config` only when `allowGitConfig` is false. Their
  // subtree forms DIFFER, verified against upstream: hooks takes `/**` (a directory of scripts),
  // config does not (a single file).
  const gitEntries: Array<[string, boolean]> = [
    ['.git/hooks', true],
    ['.git/config', false],
  ]
  for (const [suffix, isDirectory] of gitEntries) {
    if (suffix === '.git/config' && options.allowGitConfig) continue
    // On Linux the workspace-ROOT entry exists only when `.git` is a real directory: in a worktree it
    // is a FILE, and denying it would make bubblewrap fail.
    if (platform === 'darwin' || options.dotGitIsDirectory === true)
      literalEntries.push(resolve(options.cwd, suffix))
    if (platform === 'darwin') entries.push(isDirectory ? `**/${suffix}/**` : `**/${suffix}`)
  }
  return {
    entries,
    literalEntries,
    ...(platform === 'darwin' ? { anchor: options.cwd } : {}),
  }
}
