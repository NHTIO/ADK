import { tmpdir } from 'node:os'
import { execFileSync } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'

const dist = resolve(process.env.ADK_TEST_DIST || 'dist')
const required = process.env.TEST_REQUIRE_DIST === '1'

describe.skipIf(!existsSync(join(dist, 'package.json')) && !required)(
  'published declarations',
  () => {
    let directory: string
    let manifest: { exports: Record<string, { types?: string }> }

    beforeEach(async () => {
      directory = await mkdtemp(join(tmpdir(), 'adk-consumer-'))
      manifest = JSON.parse(await readFile(join(dist, 'package.json'), 'utf8'))
      await mkdir(join(directory, 'node_modules/@nhtio'), { recursive: true })
      await symlink(dist, join(directory, 'node_modules/@nhtio/adk'), 'dir')
      await writeFile(join(directory, 'package.json'), '{"type":"module"}')
    })

    afterEach(async () => {
      await rm(directory, { recursive: true, force: true })
    })

    it('resolve exports and retain types under NodeNext and bundler', async () => {
      for (const entry of Object.values(manifest.exports)) {
        if (entry.types) expect(existsSync(join(dist, entry.types)), entry.types).toBe(true)
      }
      await writeFile(
        join(directory, 'consumer.ts'),
        `import { orderingGuardDispatchMiddleware } from '@nhtio/adk/batteries/validation';
import { Tokenizable } from '@nhtio/adk';
import { summariseTurns } from '@nhtio/adk/batteries/context/compact';
import { createFsNode } from '@nhtio/adk/batteries/sandbox/node';
import { validateRecords } from '@nhtio/adk/batteries/vector/validation';
import type { LiteRtLmAdapter, LiteRtMessage, LiteRtToolCall } from '@nhtio/adk/batteries/llm/litert_lm';
// Unresolved imports become error types that behave like any, so test assignment instead.
declare const probe: unique symbol;
// @ts-expect-error must not be any
const a: typeof orderingGuardDispatchMiddleware = probe;
// @ts-expect-error must not be any
const b: Tokenizable = probe;
// @ts-expect-error must not be any
const c: typeof summariseTurns = probe;
// @ts-expect-error must not be any
const d: typeof createFsNode = probe;
// @ts-expect-error must not be any
const e: typeof validateRecords = probe;
// @ts-expect-error must not be any
const f: LiteRtLmAdapter = probe;
// @ts-expect-error must not be any
const g: LiteRtMessage = probe;
// @ts-expect-error must not be any
const h: LiteRtMessage['content'] = probe;
// @ts-expect-error must not be any
const i: LiteRtToolCall = probe;
// @ts-expect-error must not be any
const j: LiteRtToolCall['function'] = probe;
`
      )
      for (const mode of ['NodeNext', 'bundler']) {
        execFileSync(
          process.execPath,
          [
            resolve('node_modules/typescript/bin/tsc'),
            '--noEmit',
            '--skipLibCheck',
            '--strict',
            '--target',
            'ES2022',
            '--module',
            mode === 'NodeNext' ? 'NodeNext' : 'ESNext',
            '--moduleResolution',
            mode,
            join(directory, 'consumer.ts'),
          ],
          { stdio: 'pipe' }
        )
      }
    })

    it('checks every published declaration without skipLibCheck', async () => {
      const imports = Object.entries(manifest.exports)
        .filter(([, entry]) => entry.types)
        .map(([path], i) => {
          const subpath = path === '.' ? '' : path.slice(1)
          return `import type * as m${i} from '@nhtio/adk${subpath}';\nexport type T${i} = typeof m${i};`
        })
      expect(imports.length).toBeGreaterThan(0)
      await writeFile(join(directory, 'consumer.ts'), imports.join('\n'))
      const errors: string[] = []
      for (const mode of ['NodeNext', 'bundler']) {
        try {
          execFileSync(
            process.execPath,
            [
              resolve('node_modules/typescript/bin/tsc'),
              '--noEmit',
              '--strict',
              '--target',
              'ES2022',
              '--module',
              mode === 'NodeNext' ? 'NodeNext' : 'ESNext',
              '--moduleResolution',
              mode,
              join(directory, 'consumer.ts'),
            ],
            { cwd: directory, stdio: 'pipe' }
          )
        } catch (error) {
          const failure = error as { status?: number | null; stdout?: Buffer; stderr?: Buffer }
          const output = `${failure.stdout ?? ''}${failure.stderr ?? ''}`
          expect(failure.status, output).toBe(2)
          const diagnostics = [...output.matchAll(/^(.+?)\(\d+,\d+\): error TS\d+:.*$/gm)]
          expect(diagnostics.length, output).toBeGreaterThan(0)
          for (const diagnostic of diagnostics) {
            const file = resolve(directory, diagnostic[1])
            const realFile = existsSync(file) ? realpathSync(file) : file
            const rel = relative(realpathSync(dist), realFile)
            if (
              realFile === realpathSync(join(directory, 'consumer.ts')) ||
              rel === '' ||
              (!rel.startsWith('..') && !isAbsolute(rel))
            ) {
              errors.push(`${mode}: ${diagnostic[0]}`)
            }
          }
        }
      }
      expect(errors).toEqual([])
    }, 120_000)
  }
)
