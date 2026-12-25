import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { NetworkConfigSchema } from '@anthropic-ai/sandbox-runtime'
import { mapPolicy } from '../../../../src/batteries/sandbox/node/srt_enforcer'
import { chmodSync, mkdtempSync, mkdirSync, rmSync, symlinkSync } from 'node:fs'
import { createRipgrepSearch } from '../../../../src/batteries/sandbox/node/search_ripgrep'
import {
  derivedRulesFromSrt,
  createFsNode,
  DANGEROUS_FILES,
  DANGEROUS_DIRECTORIES,
  reproduceMandatoryDeny,
  primeGlobMatcher,
  loadGlobToRegex,
  loadDenyGlobRegex,
} from '../../../../src/batteries/sandbox/node/fs_node'
import type { SandboxPolicyEnforcer } from '../../../../src/batteries/sandbox/contracts/policy_enforcer'

const stream = (text: string) =>
  new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(new TextEncoder().encode(text))
      c.close()
    },
  })
const policy = (extra: Record<string, unknown> = {}) =>
  ({ filesystem: {}, network: {}, ...extra }) as any

describe('sandbox node enforcer and adapters', () => {
  it('uses resolved rule kinds for read precedence', async () => {
    await primeGlobMatcher(['/zz/*/docs'])
    for (const [deny, allow, path, expected] of [
      ['/zz/a/**', '/zz/*/docs', '/zz/a/docs', true],
      ['/zz/a', '/zz/*/docs', '/zz/a/docs', true],
      ['/zz/a', '/zz/**', '/zz/a/b', false],
      ['/zz/a/**', '/zz/**', '/zz/a/b', false],
      ['/zz/a/**', '/zz/a/docs', '/zz/a/docs/f', true],
    ] as const) {
      const fs = createFsNode(
        derivedRulesFromSrt({
          platform: 'darwin',
          read: { denyOnly: [deny], allowWithinDeny: [allow] },
          write: { allowOnly: [], denyWithinAllow: [] },
        })
      )
      expect(fs.canRead(path), `${deny} ${allow} ${path}`).toBe(expected)
    }
  })

  it('preserves glob read carve-outs and own credential exceptions', async () => {
    await primeGlobMatcher(['/p/**', '/p/**/*.md', '/p/docs/**'])
    const first = createFsNode(
      derivedRulesFromSrt({
        platform: 'darwin',
        read: { denyOnly: ['/p'], allowWithinDeny: ['/p/**/*.md'] },
        write: { allowOnly: [], denyWithinAllow: [] },
      })
    )
    expect(first.canRead('/p/a.md')).toBe(true)
    const second = createFsNode(
      derivedRulesFromSrt({
        platform: 'darwin',
        read: { denyOnly: ['/p/**'], allowWithinDeny: ['/p/docs/**'] },
        write: { allowOnly: [], denyWithinAllow: [] },
      })
    )
    expect(second.canRead('/p/docs/x')).toBe(true)
    const credential = createFsNode(
      derivedRulesFromSrt({
        platform: 'darwin',
        read: {
          denyOnly: ['/p'],
          credentialDenyOnly: ['/p'],
          allowWithinDeny: ['/p/open'],
          ownAllowWithinDeny: ['/p/open'],
        },
        write: { allowOnly: [], denyWithinAllow: [] },
      })
    )
    expect(credential.canRead('/p/open/file')).toBe(true)
    expect(credential.canRead('/p/secret')).toBe(false)
  })

  it('keeps specific denies, credential denies and unlistable regions closed', () => {
    const rules = derivedRulesFromSrt({
      platform: 'linux',
      read: {
        denyOnly: ['/project', '/project/public/secret', '/credentials', '/unlisted'],
        allowWithinDeny: ['/project/public', '/credentials', '/unlisted/open'],
        credentialDenyOnly: ['/credentials'],
        unlistableDenyDirs: ['/unlisted'],
      },
      write: { allowOnly: ['/'], denyWithinAllow: [] },
    })
    const fs = createFsNode(rules)
    expect(fs.canRead('/project/public/file')).toBe(true)
    expect(fs.canRead('/project/public/secret/file')).toBe(false)
    expect(fs.canRead('/credentials/key')).toBe(false)
    expect(fs.canRead('/unlisted/open/file')).toBe(false)
    expect(fs.canWrite('/project/public/file')).toBe(true)
  })

  it('reads glob-shaped deny names literally but never grants literal allow readings', async () => {
    await primeGlobMatcher(['/w/[a]'])
    const denied = createFsNode(
      derivedRulesFromSrt({
        platform: 'linux',
        read: { denyOnly: ['/w/[a]'] },
        write: { allowOnly: ['/w'], denyWithinAllow: ['/w/[a]'] },
      })
    )
    expect(denied.canRead('/w/[a]/x')).toBe(false)
    expect(denied.canWrite('/w/[a]/x')).toBe(false)
    const allowed = createFsNode(
      derivedRulesFromSrt({
        platform: 'linux',
        read: { denyOnly: ['/w'], allowWithinDeny: ['/w/[a]'] },
        write: { allowOnly: ['/w/[a]'], denyWithinAllow: [] },
      })
    )
    expect(allowed.canRead('/w/[a]/x')).toBe(false)
    expect(allowed.canWrite('/w/[a]/x')).toBe(false)
  })

  it('uses subtree coverage only for restrictive macOS globs', async () => {
    await primeGlobMatcher(['**/secrets'])
    const fs = createFsNode(
      derivedRulesFromSrt({
        platform: 'darwin',
        read: { denyOnly: ['**/secrets'], allowWithinDeny: ['**/secrets'] },
        write: { allowOnly: ['/'], denyWithinAllow: ['**/secrets'] },
      })
    )
    const local = join(process.cwd(), 'x/secrets')
    expect(fs.canRead(`${local}/key`)).toBe(false)
    expect(fs.canWrite(`${local}/key`)).toBe(false)
    expect(fs.canRead(local)).toBe(true)
    expect(fs.canRead('/x/secrets/key')).toBe(true)
    expect(fs.canWrite('/x/secrets/key')).toBe(true)
    const absolute = createFsNode(
      derivedRulesFromSrt({
        platform: 'darwin',
        read: { denyOnly: ['/**/secrets'], allowWithinDeny: ['/**/secrets'] },
        write: { allowOnly: ['/'], denyWithinAllow: ['/**/secrets'] },
      })
    )
    expect(absolute.canRead('/x/secrets/key')).toBe(false)
    expect(absolute.canWrite('/x/secrets/key')).toBe(false)
    expect(absolute.canRead('/x/secrets')).toBe(true)
  })

  it('keeps symlinked allows at their spelled location while resolving denies', async () => {
    const mac = await import('@anthropic-ai/sandbox-runtime/dist/sandbox/macos-sandbox-utils.js')
    const root = mkdtempSync(join(tmpdir(), 'adk-links-'))
    try {
      const inside = join(root, 'in')
      mkdirSync(inside)
      const sibling = join(root, 'sibling')
      const outside = mkdtempSync(join(tmpdir(), 'adk-link-target-'))
      try {
        mkdirSync(sibling)
        for (const [name, target] of [
          ['sibling', sibling],
          ['outside', outside],
        ]) {
          const link = join(inside, name)
          mkdirSync(join(target, 'sub'))
          symlinkSync(target, link)
          for (const [suffix, candidate] of [
            ['', 'sub'],
            ['/sub', 'sub/k'],
            ['/*', 'f'],
          ]) {
            const rule = link + suffix
            const path = join(target, candidate)
            await primeGlobMatcher([rule])
            for (const platform of ['darwin', 'linux'] as const) {
              const allow = createFsNode(
                derivedRulesFromSrt({
                  platform,
                  read: { denyOnly: ['/'], allowWithinDeny: [rule] },
                  write: { allowOnly: [rule], denyWithinAllow: [] },
                })
              )
              const deny = createFsNode(
                derivedRulesFromSrt({
                  platform,
                  read: { denyOnly: [rule] },
                  write: { allowOnly: ['/'], denyWithinAllow: [rule] },
                })
              )
              expect(allow.canRead(path), `${platform} ${rule} read allow`).toBe(false)
              expect(allow.canWrite(path), `${platform} ${rule} write allow`).toBe(false)
              expect(deny.canRead(path), `${platform} ${rule} read deny`).toBe(false)
              expect(deny.canWrite(path), `${platform} ${rule} write deny`).toBe(false)
              if (suffix !== '/*') {
                const literal = createFsNode(
                  derivedRulesFromSrt({
                    platform,
                    read: { denyOnly: ['/'], literalAllowWithinDeny: [rule] },
                    write: { allowOnly: [], denyWithinAllow: [], literalAllowOnly: [rule] },
                  })
                )
                const literalDeny = createFsNode(
                  derivedRulesFromSrt({
                    platform,
                    read: { denyOnly: [], literalDenyOnly: [rule] },
                    write: {
                      allowOnly: ['/'],
                      denyWithinAllow: [],
                      literalDenyWithinAllow: [rule],
                    },
                  })
                )
                expect(literal.canRead(path)).toBe(false)
                expect(literal.canWrite(path)).toBe(false)
                expect(literalDeny.canRead(path)).toBe(false)
                expect(literalDeny.canWrite(path)).toBe(false)
              }
              if (platform === 'darwin') {
                const command = mac.wrapCommandWithSandboxMacOS({
                  command: 'true',
                  needsNetworkRestriction: false,
                  readConfig: { denyOnly: ['/'], allowWithinDeny: [rule] },
                  writeConfig: { allowOnly: [rule], denyWithinAllow: [] },
                })
                for (const axis of ['read', 'write']) {
                  const section = command
                    .split(axis === 'read' ? '; File read' : '; File write')[1]
                    .split(';', 1)[0]
                  const blocks = section.matchAll(
                    new RegExp(
                      `\\(allow file-${axis}\\*([\\s\\S]*?)\\(with message [^\\n]*\\)\\)`,
                      'g'
                    )
                  )
                  let matches = false
                  for (const block of blocks)
                    for (const filter of block[1].matchAll(
                      /\((subpath|regex) ("(?:\\\\.|[^"\\\\])*")\)/g
                    )) {
                      const value: string = JSON.parse(filter[2])
                      if (
                        filter[1] === 'regex'
                          ? new RegExp(value).test(path)
                          : path === value || path.startsWith(`${value}/`)
                      )
                        matches = true
                    }
                  // Newer profiles also allow the parent-resolved spelling for reads.
                  if (axis === 'write') expect(matches, `profile ${axis} ${rule}`).toBe(false)
                  if (!matches)
                    expect(axis === 'read' ? allow.canRead(path) : allow.canWrite(path)).toBe(false)
                }
              }
            }
          }
        }
      } finally {
        rmSync(outside, { recursive: true, force: true })
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('contains unresolvable rules to their own paths', () => {
    const root = mkdtempSync(join(tmpdir(), 'adk-rule-error-'))
    const locked = join(root, 'lock')
    mkdirSync(join(locked, 's'), { recursive: true })
    symlinkSync('loop2', join(root, 'loop1'))
    symlinkSync('loop1', join(root, 'loop2'))
    symlinkSync(locked, join(root, 'link'))
    try {
      if (process.getuid?.() !== 0) chmodSync(locked, 0)
      for (const platform of ['darwin', 'linux'] as const) {
        const bases = [
          join(root, 'loop1'),
          ...(process.getuid?.() === 0 ? [] : [locked, join(root, 'link')]),
        ]
        for (const base of bases)
          for (const suffix of ['/s/x', '/s/*']) {
            const rule = base + suffix
            const denied = createFsNode(
              derivedRulesFromSrt({
                platform,
                read: { denyOnly: [rule] },
                write: { allowOnly: [root], denyWithinAllow: [rule] },
              })
            )
            expect(denied.canRead(join(root, 'ok/f')), `${platform} ${rule} read`).toBe(true)
            expect(denied.canWrite(join(root, 'ok/f')), `${platform} ${rule} write`).toBe(true)
            expect(denied.canRead(base + '/s/x')).toBe(false)
            expect(denied.canWrite(base + '/s/x')).toBe(false)
            const allowed = createFsNode(
              derivedRulesFromSrt({
                platform,
                read: { denyOnly: ['/'], allowWithinDeny: [rule, join(root, 'ok')] },
                write: { allowOnly: [rule, join(root, 'ok')], denyWithinAllow: [] },
              })
            )
            expect(allowed.canRead(join(root, 'ok/f'))).toBe(true)
            expect(allowed.canWrite(join(root, 'ok/f'))).toBe(true)
            expect(allowed.canRead(base + '/s/x')).toBe(false)
            expect(allowed.canWrite(base + '/s/x')).toBe(false)
          }
      }
    } finally {
      chmodSync(locked, 0o700)
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('resolves missing paths and dangling links before evaluating policy', () => {
    const root = mkdtempSync(join(tmpdir(), 'adk-new-path-'))
    try {
      const inside = join(root, 'in')
      const outside = join(root, 'out/dir')
      mkdirSync(inside, { recursive: true })
      mkdirSync(outside, { recursive: true })
      symlinkSync(outside, join(inside, 'esc'))
      symlinkSync('../out/dir/missing', join(inside, 'dangling'))
      symlinkSync('loop2', join(inside, 'loop1'))
      symlinkSync('loop1', join(inside, 'loop2'))
      for (const platform of ['darwin', 'linux'] as const) {
        for (const [spelled, target] of [
          [join(inside, 'esc/new/deep/file'), join(outside, 'new/deep/file')],
          [join(inside, 'dangling/deep/file'), join(outside, 'missing/deep/file')],
        ]) {
          const narrow = createFsNode(
            derivedRulesFromSrt({
              platform,
              read: { denyOnly: ['/'], allowWithinDeny: [inside] },
              write: { allowOnly: [inside], denyWithinAllow: [] },
            })
          )
          expect(narrow.canRead(spelled), `${platform} read narrow`).toBe(false)
          expect(narrow.canWrite(spelled), `${platform} write narrow`).toBe(false)
          for (const denied of [outside, spelled]) {
            const restricted = createFsNode(
              derivedRulesFromSrt({
                platform,
                read: { denyOnly: [denied] },
                write: { allowOnly: [root], denyWithinAllow: [denied] },
              })
            )
            const candidate = denied === spelled ? target : spelled
            expect(restricted.canRead(candidate), `${platform} read ${denied}`).toBe(false)
            expect(restricted.canWrite(candidate), `${platform} write ${denied}`).toBe(false)
          }
        }
        const open = createFsNode(
          derivedRulesFromSrt({
            platform,
            read: { denyOnly: [] },
            write: { allowOnly: [root], denyWithinAllow: [] },
          })
        )
        expect(open.canRead(join(inside, 'loop1/file'))).toBe(false)
        expect(open.canWrite(join(inside, 'loop1/file'))).toBe(false)
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('fails closed for invalid glob allows before and after priming', async () => {
    const rule = '/q/[z-a]'
    const fs = createFsNode(
      derivedRulesFromSrt({
        platform: 'darwin',
        read: { denyOnly: [] },
        write: { allowOnly: [rule], denyWithinAllow: [] },
      })
    )
    expect(fs.canWrite(rule)).toBe(false)
    await primeGlobMatcher([rule])
    expect(fs.canWrite(rule)).toBe(false)
    const mac = await import('@anthropic-ai/sandbox-runtime/dist/sandbox/macos-sandbox-utils.js')
    let profile: string
    try {
      profile = mac.wrapCommandWithSandboxMacOS({
        command: 'true',
        needsNetworkRestriction: false,
        readConfig: { denyOnly: [] },
        writeConfig: { allowOnly: [rule], denyWithinAllow: [] },
      })
    } catch (error) {
      // Older profiles reject the invalid regular expression outright.
      expect(String(error)).toMatch(/Invalid regular expression/)
      expect(fs.canWrite(rule)).toBe(false)
      return
    }
    const section = profile.split('; File write')[1].split(';', 1)[0]
    const allow = section.match(/\(allow file-write\*([\s\S]*?)\(with message/)
    expect(allow).not.toBeNull()
    const filters = [...(allow?.[1].matchAll(/\((subpath|regex) ("(?:\\\\.|[^"\\\\])*")\)/g) ?? [])]
    const profileAllows = filters.some((filter) => {
      const value: string = JSON.parse(filter[2])
      return filter[1] === 'regex'
        ? new RegExp(value).test(rule)
        : rule === value || rule.startsWith(`${value}/`)
    })
    if (!profileAllows) expect(fs.canWrite(rule)).toBe(false)
  })

  it('matches profile glob boundaries without including the anchor', async () => {
    const mac = await import('@anthropic-ai/sandbox-runtime/dist/sandbox/macos-sandbox-utils.js')
    const cases = [
      { deny: [] as string[], allow: ['/zz/a/*'], target: '/zz/a', read: true, write: false },
      { deny: ['/zz'], allow: ['/zz/a/*'], target: '/zz/a', read: false, write: false },
      { deny: ['/zz/*'], allow: [] as string[], target: '/zz', read: true, write: false },
      { deny: ['/zz/*'], allow: ['/zz/a/*'], target: '/zz/a/b', read: true, write: false },
      { deny: [] as string[], allow: ['/zz/a/**'], target: '/zz/a', read: true, write: true },
    ]
    await primeGlobMatcher(cases.flatMap(({ deny, allow }) => [...deny, ...allow]))
    for (const { deny, allow, target, read, write } of cases) {
      const stripped = (entries: string[]) => entries.map((entry) => entry.replace(/\/\*\*$/, ''))
      const command = mac.wrapCommandWithSandboxMacOS({
        command: 'true',
        needsNetworkRestriction: false,
        readConfig: { denyOnly: stripped(deny), allowWithinDeny: stripped(allow) },
        writeConfig: { allowOnly: stripped(allow), denyWithinAllow: stripped(deny) },
      })
      const profile = command.split('; File read')[1].split('; File write')[0]
      const section = command.split('; File write')[1].split(';', 1)[0]
      const evaluate = (text: string, axis: 'read' | 'write') => {
        type Expr = string | Expr[]
        const tokens = text.match(/"(?:\\.|[^"\\])*"|[()]|[^\s()"]+/g) ?? []
        let index = 0
        const parse = (): Expr => {
          const token = tokens[index++]
          if (token !== '(') return token.startsWith('"') ? JSON.parse(token) : token
          const children: Expr[] = []
          while (tokens[index] !== ')') children.push(parse())
          index++
          return children
        }
        const matchesFilter = (entry: Expr): boolean => {
          if (!Array.isArray(entry)) return false
          const [kind, value] = entry
          if (kind === 'require-not') return !matchesFilter(value)
          if (kind === 'require-all') return entry.slice(1).every(matchesFilter)
          if (typeof value !== 'string') return false
          if (kind === 'regex') return new RegExp(value).test(target)
          if (kind === 'literal') return target === value
          if (kind === 'subpath')
            return target === value || target.startsWith(value === '/' ? '/' : `${value}/`)
          return false
        }
        let permitted = axis === 'read'
        while (index < tokens.length) {
          const rule = parse()
          if (
            !Array.isArray(rule) ||
            !['allow', 'deny'].includes(String(rule[0])) ||
            rule[1] !== `file-${axis}*`
          )
            continue
          const filters = rule.slice(2).filter((x) => Array.isArray(x) && x[0] !== 'with')
          if (filters.length === 0 || filters.some(matchesFilter)) permitted = rule[0] === 'allow'
        }
        return permitted
      }
      const fs = createFsNode(
        derivedRulesFromSrt({
          platform: 'darwin',
          read: { denyOnly: deny, allowWithinDeny: allow },
          write: { allowOnly: allow, denyWithinAllow: deny },
        })
      )
      expect(fs.canRead(target)).toBe(read)
      expect(fs.canWrite(target)).toBe(write)
      const profileRead = evaluate(profile, 'read')
      const profileWrite = evaluate(section, 'write')
      expect(fs.canRead(target)).toBe(profileRead)
      expect(fs.canWrite(target)).toBe(profileWrite)
    }
  })

  it('resolves relative and home policy spellings at evaluation time', async () => {
    const mac = await import('@anthropic-ai/sandbox-runtime/dist/sandbox/macos-sandbox-utils.js')
    const previous = process.cwd()
    const home = process.env.HOME
    const root = mkdtempSync(join(tmpdir(), 'adk-spelling-'))
    try {
      for (const name of ['cwd', 'cwd[1]']) {
        const cwd = join(root, name)
        mkdirSync(cwd)
        process.chdir(cwd)
        process.env.HOME = root
        for (const [rule, target] of [
          ['~/x', join(root, 'x')],
          ['rel/x', join(cwd, 'rel/x')],
          ['./x', join(cwd, 'x')],
          ['../x', join(root, 'x')],
          ['rel/*.txt', join(cwd, 'rel/a.txt')],
          ['rel/**', join(cwd, 'rel/a')],
          ['~/d/**', join(root, 'd/a')],
          [join(root, 'absolute'), join(root, 'absolute')],
        ]) {
          // SRT's manager removes this suffix before constructing the profile.
          const profileRule = rule.endsWith('/**') ? rule.slice(0, -3) : rule
          const profileMatch = (
            axis: 'denyRead' | 'allowRead' | 'allowWrite' | 'denyWrite'
          ): boolean => {
            const profile = mac.wrapCommandWithSandboxMacOS({
              command: 'true',
              needsNetworkRestriction: false,
              readConfig: {
                denyOnly: axis === 'denyRead' ? [profileRule] : axis === 'allowRead' ? ['/'] : [],
                allowWithinDeny: axis === 'allowRead' ? [profileRule] : [],
              },
              writeConfig: {
                allowOnly: axis === 'allowWrite' ? [profileRule] : ['/'],
                denyWithinAllow: axis === 'denyWrite' ? [profileRule] : [],
              },
            })
            const section = profile
              .split(axis.endsWith('Read') ? '; File read' : '; File write')[1]
              .split(axis.endsWith('Read') ? '; File write' : ';', 1)[0]
            const operation = axis.startsWith('deny') ? 'deny' : 'allow'
            const access = axis.endsWith('Read') ? 'read' : 'write'
            const blocks = section.matchAll(
              new RegExp(
                `\\(${operation} file-${access}\\*([\\s\\S]*?)\\(with message [^\\n]*\\)\\)`,
                'g'
              )
            )
            for (const block of blocks) {
              for (const filter of block[1].matchAll(
                /\((subpath|regex) ("(?:\\\\.|[^"\\\\])*")\)/g
              )) {
                const value: string = JSON.parse(filter[2])
                if (
                  filter[1] === 'regex'
                    ? new RegExp(value).test(target)
                    : target === value || target.startsWith(value === '/' ? '/' : `${value}/`)
                )
                  return true
              }
            }
            return false
          }
          await primeGlobMatcher([rule])
          const fs = createFsNode(
            derivedRulesFromSrt({
              platform: 'darwin',
              read: { denyOnly: [rule] },
              write: { allowOnly: ['/'], denyWithinAllow: [rule] },
            })
          )
          expect(fs.canRead(target), `read deny ${name} ${rule}`).toBe(false)
          expect(fs.canWrite(target), `write deny ${name} ${rule}`).toBe(false)
          const allowed = createFsNode(
            derivedRulesFromSrt({
              platform: 'darwin',
              read: { denyOnly: ['/'], allowWithinDeny: [rule] },
              write: { allowOnly: [rule], denyWithinAllow: [] },
            })
          )
          expect(allowed.canRead(target), `read allow ${name} ${rule}`).toBe(true)
          expect(allowed.canWrite(target), `write allow ${name} ${rule}`).toBe(true)
          for (const [axis, actual] of [
            ['denyRead', !fs.canRead(target)],
            ['allowRead', allowed.canRead(target)],
            ['allowWrite', allowed.canWrite(target)],
            ['denyWrite', !fs.canWrite(target)],
          ] as const) {
            const profiled = profileMatch(axis)
            expect(actual, `${axis} ${name} ${rule}`).toBe(profiled)
          }
        }
      }
    } finally {
      process.chdir(previous)
      if (home === undefined) delete process.env.HOME
      else process.env.HOME = home
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('folds reproduced Linux mandatory paths while preserving ordinary writes', () => {
    const mandatory = reproduceMandatoryDeny({
      cwd: '/w',
      platform: 'linux',
      allowGitConfig: false,
      dotGitIsDirectory: true,
    })
    const fs = createFsNode(
      derivedRulesFromSrt({
        platform: 'linux',
        read: { denyOnly: [] },
        write: { allowOnly: ['/w'], denyWithinAllow: [] },
        mandatoryDeny: {
          form: 'expanded-paths',
          ...mandatory,
          allowGitConfig: false,
          searchDepth: 3,
        },
      })
    )
    expect(fs.canWrite('/w/.BASHRC')).toBe(false)
    expect(fs.canWrite('/w/.VSCode/x')).toBe(false)
    expect(fs.canWrite('/w/.git/hooks/a')).toBe(false)
    expect(fs.canWrite('/w/ordinary')).toBe(true)
  })

  it('resolves either upstream glob module and propagates unrelated errors', async () => {
    const matcher = (glob: string) => glob
    const paths: string[] = []
    expect(
      await loadGlobToRegex(async (path) => {
        paths.push(path)
        return { globToRegex: matcher }
      })
    ).toBe(matcher)
    expect(paths).toHaveLength(1)

    expect(paths[0]).toContain('sandbox-utils.js')
    expect(
      await loadGlobToRegex(async (path) =>
        path.endsWith('glob-pattern.js') ? { globToRegex: matcher } : {}
      )
    ).toBe(matcher)
    await expect(loadGlobToRegex(async () => ({}))).rejects.toThrow(
      /sandbox-utils\.js.*glob-pattern\.js/
    )
    expect(await loadDenyGlobRegex(async () => ({ denyGlobRegex: matcher }))).toBe(matcher)
    await expect(loadDenyGlobRegex(async () => ({}))).rejects.toThrow(
      /denyGlobRegex.*sandbox-utils\.js.*glob-pattern\.js/
    )
    expect(
      await loadDenyGlobRegex(async (path) =>
        path.endsWith('sandbox-utils.js') ? {} : { denyGlobRegex: matcher }
      )
    ).toBe(matcher)
    const failure = new Error('broken dependency')
    await expect(
      loadGlobToRegex(async () => {
        throw failure
      })
    ).rejects.toBe(failure)
  })

  it('matches literal read and write lists without interpreting brackets', () => {
    const readDeny = ['/tmp/x/[a]']
    const rules = derivedRulesFromSrt({
      platform: 'darwin',
      read: {
        denyOnly: [],
        literalDenyOnly: readDeny,
        literalAllowWithinDeny: ['/tmp/x/[a]/open'],
      },
      write: {
        allowOnly: [],
        denyWithinAllow: [],
        literalAllowOnly: ['/tmp/x/[a]'],
        literalDenyWithinAllow: ['/tmp/x/[a]/no'],
      },
    })
    readDeny.push('/tmp/other')
    expect(rules.read.literalDenyOnly).toEqual(['/tmp/x/[a]'])
    const fs = createFsNode(rules)
    expect(fs.canRead('/tmp/x/[a]/f')).toBe(false)
    expect(fs.canRead('/tmp/x/a/f')).toBe(true)
    expect(fs.canRead('/tmp/x/[a]/open/f')).toBe(true)
    expect(fs.canWrite('/tmp/x/[a]/f')).toBe(true)
    expect(fs.canWrite('/tmp/x/a/f')).toBe(false)
    expect(fs.canWrite('/tmp/x/[a]/no/f')).toBe(false)
  })

  it('uses the installed glob matcher when priming wildcard denies', async () => {
    await primeGlobMatcher(['/tmp/adk-prime-test/*.secret'])
    const fs = createFsNode(
      derivedRulesFromSrt({
        platform: 'darwin',
        read: { denyOnly: ['/tmp/adk-prime-test/*.secret'] },
        write: { allowOnly: [], denyWithinAllow: [] },
      })
    )
    expect(fs.canRead('/tmp/adk-prime-test/ordinary.txt')).toBe(true)
    expect(fs.canRead('/tmp/adk-prime-test/private.secret')).toBe(false)
  })

  it('maps every absent ADK axis to explicit SRT arrays and pins restrictive knobs', () => {
    const mapped = mapPolicy(policy())
    expect(mapped.filesystem).toMatchObject({
      denyRead: [],
      allowRead: [],
      allowWrite: [],
      denyWrite: [],
      allowGitConfig: false,
    })
    expect(mapped.network).toMatchObject({
      allowedDomains: [],
      deniedDomains: [],
      deniedDomainReasons: {},
      strictAllowlist: true,
      allowLocalBinding: false,
      allowUnixSockets: [],
      allowMachLookup: [],
    })
    expect(mapped.git).toEqual({ safeDirectories: [process.cwd()] })
    expect(Object.hasOwn(mapped.filesystem, 'gitSafeDirectories')).toBe(false)
  })

  it('documents that SRT rejects the former disabled-network encoding', () => {
    expect(
      NetworkConfigSchema.safeParse({ allowedDomains: ['*'], deniedDomains: [] }).success
    ).toBe(false)
  })

  it('omits disabled network config and maps restricted domains to SRT-valid config', () => {
    const disabled = mapPolicy(policy({ network: { disabled: true } }))
    expect(disabled.network).toBeUndefined()
    expect(NetworkConfigSchema.safeParse(disabled.network).success).toBe(false)

    const restricted = mapPolicy(
      policy({ network: { allowedDomains: ['example.com'], deniedDomains: ['bad.example'] } })
    )
    expect(NetworkConfigSchema.safeParse(restricted.network).success).toBe(true)
    expect(restricted.network).toMatchObject({
      allowedDomains: ['example.com'],
      deniedDomains: ['bad.example'],
    })
    expect(() =>
      mapPolicy(policy({ network: { disabled: true, allowedDomains: ['foo.com'] } }))
    ).toThrow('network.disabled contradicts')
    expect(() =>
      mapPolicy(
        policy({
          network: {
            disabled: true,
            deniedDomains: ['foo.com'],
            deniedDomainReasons: { 'foo.com': 'x' },
          },
        })
      )
    ).toThrow('network.disabled contradicts')
  })

  it('keeps disabled filesystem read and write axes distinct', () => {
    const disabled = mapPolicy(policy({ filesystem: { disabled: true } }))
    expect(disabled.filesystem).toMatchObject({
      denyRead: [],
      allowRead: [],
      allowWrite: [],
      denyWrite: [],
    })
    const rules = derivedRulesFromSrt({
      platform: 'darwin',
      read: { denyOnly: [] },
      write: { allowOnly: ['/'], denyWithinAllow: [] },
      filesystemDisabled: true,
    })
    expect(createFsNode(rules).canRead('/anything')).toBe(true)
    expect(createFsNode(rules).canWrite('/anything')).toBe(true)
    const enabled = derivedRulesFromSrt({
      platform: 'darwin',
      read: { denyOnly: [] },
      write: { allowOnly: ['/'], denyWithinAllow: [] },
    })
    expect(createFsNode(enabled).canWrite('/anything')).toBe(true)
    expect(
      createFsNode(
        derivedRulesFromSrt({
          platform: 'darwin',
          read: { denyOnly: [] },
          write: { allowOnly: [], denyWithinAllow: [] },
        })
      ).canWrite('/anything')
    ).toBe(false)
  })

  it('applies read allow-after-deny and write deny-after-allow precedence', () => {
    const node = createFsNode(
      derivedRulesFromSrt({
        platform: 'darwin',
        read: { denyOnly: ['/secret'], allowWithinDeny: ['/secret/open'] },
        write: { allowOnly: ['/tmp'], denyWithinAllow: ['/tmp/no'] },
      })
    )
    expect(node.canRead('/secret/file')).toBe(false)
    expect(node.canRead('/secret/open')).toBe(true)
    expect(node.canWrite('/tmp/file')).toBe(true)
    expect(node.canWrite('/tmp/no')).toBe(false)
  })

  it('pins the four case rules', () => {
    const mac = createFsNode(
      derivedRulesFromSrt({
        platform: 'darwin',
        read: { denyOnly: ['*.bashrc'] },
        write: { allowOnly: ['/'], denyWithinAllow: [] },
        mandatoryDeny: {
          form: 'glob',
          literalEntries: [],
          entries: ['.bashrc'],
          allowGitConfig: false,
          searchDepth: 3,
        },
      })
    )
    expect(mac.canRead('.BASHRC')).toBe(true)
    const linux = createFsNode(
      derivedRulesFromSrt({
        platform: 'linux',
        read: { denyOnly: ['.bashrc'] },
        write: { allowOnly: ['/'], denyWithinAllow: [] },
        mandatoryDeny: {
          form: 'expanded-paths',
          literalEntries: [],
          entries: ['.bashrc'],
          allowGitConfig: false,
          searchDepth: 3,
        },
      })
    )
    expect(linux.canWrite('.BASHRC')).toBe(false)
    const git = createFsNode(
      derivedRulesFromSrt({
        platform: 'linux',
        read: { denyOnly: [] },
        write: { allowOnly: ['/'], denyWithinAllow: [] },
        mandatoryDeny: {
          form: 'expanded-paths',
          literalEntries: [],
          entries: ['.git/hooks', '.git/config'],
          allowGitConfig: false,
          searchDepth: 3,
        },
      })
    )
    expect(git.canWrite('sub/repo/.GIT/hooks/pre-commit')).toBe(true)
    expect(
      createFsNode(
        derivedRulesFromSrt({
          platform: 'darwin',
          read: { denyOnly: ['foo'] },
          write: { allowOnly: ['/'], denyWithinAllow: [] },
        })
      ).canRead('FOO')
    ).toBe(true)
  })

  it('matches installed macOS mandatory-deny behaviour inside and outside a literal cwd', async () => {
    const upstream = await import('@anthropic-ai/sandbox-runtime/dist/sandbox/sandbox-utils.js')
    const mac: {
      wrapCommandWithSandboxMacOS: (params: {
        command: string
        needsNetworkRestriction: boolean
        readConfig: { denyOnly: string[] }
        writeConfig: { allowOnly: string[]; denyWithinAllow: string[] }
      }) => string
      macGetMandatoryDenyEntries: (
        allow: boolean
      ) => Array<{ path: string; glob: boolean; anchor?: string }>
    } = await import('@anthropic-ai/sandbox-runtime/dist/sandbox/macos-sandbox-utils.js')
    expect(DANGEROUS_FILES).toEqual(upstream.DANGEROUS_FILES)
    expect(DANGEROUS_DIRECTORIES).toEqual(
      upstream.getDangerousDirectories().filter((x: string) => x !== '.git')
    )
    const denyGlob = await loadDenyGlobRegex()
    const previous = process.cwd()
    const root = mkdtempSync(join(tmpdir(), 'adk-parity-'))
    const cwd = join(root, 'cwd[1]')
    mkdirSync(cwd)
    try {
      process.chdir(cwd)
      for (const allowGitConfig of [false, true]) {
        const entries = mac.macGetMandatoryDenyEntries(allowGitConfig)
        const ours = reproduceMandatoryDeny({ cwd, allowGitConfig, platform: 'darwin' })
        await primeGlobMatcher(ours.entries, true)
        const evaluator = createFsNode(
          derivedRulesFromSrt({
            platform: 'darwin',
            read: { denyOnly: [] },
            write: { allowOnly: ['/'], denyWithinAllow: [] },
            mandatoryDeny: { form: 'glob', ...ours, allowGitConfig, searchDepth: 3 },
          })
        )
        const names = [...DANGEROUS_FILES, ...DANGEROUS_DIRECTORIES, '.git/hooks', '.git/config']
        for (const base of [cwd, join(cwd, 'nested'), join(root, 'outside')]) {
          for (const name of names)
            for (const suffix of ['', '/file']) {
              const path = join(base, name) + suffix
              const denied = entries.some((entry) => {
                if (!entry.glob) return path === entry.path || path.startsWith(`${entry.path}/`)
                const anchor = entry.anchor
                if (anchor && !path.startsWith(`${anchor}/`)) return false
                const pattern = anchor ? entry.path.slice(anchor.length + 1) : entry.path
                const value = anchor ? path.slice(anchor.length + 1) : path
                const basePattern = pattern.endsWith('/**') ? pattern.slice(0, -3) : pattern
                return new RegExp(denyGlob(basePattern)).test(value)
              })
              expect(evaluator.canWrite(path), `${allowGitConfig} ${path}`).toBe(!denied)
            }
        }
      }
    } finally {
      process.chdir(previous)
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('classifies ripgrep diagnostics before exit status and preserves all result classes', async () => {
    let diagnostics: string[] = []
    const enforcer: SandboxPolicyEnforcer = {
      isSupported: () => true,
      checkDependencies: async () => ({ errors: [], warnings: [] }),
      effectivePolicy: () => undefined,
      diagnosticsFor: () => diagnostics,
      dispose: async () => {},
      run: async () => ({
        stdout: stream(''),
        stderr: stream('regex parse error: bad'),
        completed: Promise.resolve({ exitCode: 2, failed: true }),
      }),
    }
    const search = createRipgrepSearch(enforcer, policy())
    await expect(
      (async () => {
        // Draining is the point — the throw happens during iteration, and the frames themselves
        // are not asserted here, so nothing is bound.
        for await (const frame of search.findPaths({
          root: '.',
          glob: 'x',
          maxDepth: 1,
          limit: 100,
        }))
          expect(frame).toBeTruthy()
      })()
    ).rejects.toThrow(/regex parse error/)
    diagnostics = ['denied']
    await expect(
      (async () => {
        // Draining is the point — the throw happens during iteration, and the frames themselves
        // are not asserted here, so nothing is bound.
        for await (const frame of search.findPaths({
          root: '.',
          glob: 'x',
          maxDepth: 1,
          limit: 100,
        }))
          expect(frame).toBeTruthy()
      })()
    ).rejects.toThrow(/denied-by-policy/)
  })
})
