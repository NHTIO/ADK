import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { rewriteDeclarations } from '../../../bin/rewrite_declarations'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'

const directories: string[] = []

/** Create a temporary declaration tree for one test. */
async function fixture(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'adk-dts-'))
  directories.push(directory)
  return directory
}

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true })))
})

describe('declaration specifier rewriting', () => {
  it('rewrites syntax nodes only, chooses files before directories, and is idempotent', async () => {
    const dir = await fixture()
    await mkdir(join(dir, 'folder'))
    await writeFile(join(dir, 'x.d.ts'), '')
    await writeFile(join(dir, 'existing.js'), '')
    await writeFile(join(dir, 'folder/index.d.ts'), '')
    const input = `// import './x'\nimport './x'; export * from "./folder";\ntype T = import('./x').T; declare module './x' {}\ndeclare const x: './x'; export * from './existing.js';\n`
    const expected = `// import './x'\nimport './x.js'; export * from "./folder/index.js";\ntype T = import('./x.js').T; declare module './x.js' {}\ndeclare const x: './x'; export * from './existing.js';\n`
    await writeFile(join(dir, 'index.d.ts'), input)
    await rewriteDeclarations(dir)
    expect(await readFile(join(dir, 'index.d.ts'), 'utf8')).toBe(expected)
    await rewriteDeclarations(dir)
    expect(await readFile(join(dir, 'index.d.ts'), 'utf8')).toBe(expected)
  })

  it('handles dotted names, directory forms, require imports and existing extensions', async () => {
    const dir = await fixture()
    await mkdir(join(dir, 'nested'))
    await mkdir(join(dir, 'nested/folder'))
    await writeFile(join(dir, 'index.d.ts'), '')
    await writeFile(join(dir, 'nested/foo.types.d.ts'), '')
    await writeFile(join(dir, 'nested/folder/index.d.ts'), '')
    const input = `export * from '.'; export * from '..'; export * from './folder/';\nimport x = require('./foo.types'); export * from './foo.types.js';\n`
    const expected = `export * from './index.js'; export * from '../index.js'; export * from './folder/index.js';\nimport x = require('./foo.types.js'); export * from './foo.types.js';\n`
    await writeFile(join(dir, 'nested/index.d.ts'), input)
    await rewriteDeclarations(dir)
    expect(await readFile(join(dir, 'nested/index.d.ts'), 'utf8')).toBe(expected)
    await rewriteDeclarations(dir)
    expect(await readFile(join(dir, 'nested/index.d.ts'), 'utf8')).toBe(expected)
  })

  it('rejects unresolved explicit module extensions and dotted names', async () => {
    const dir = await fixture()
    for (const value of ['./missing.js', './missing.types']) {
      await writeFile(join(dir, 'index.d.ts'), `export * from '${value}'`)
      await expect(rewriteDeclarations(dir)).rejects.toThrow(
        `Unresolved declaration specifier ${value}`
      )
    }
  })

  it('fails on unresolved relative specifiers', async () => {
    const dir = await fixture()
    await writeFile(join(dir, 'index.d.ts'), "export * from './missing'\n")
    await expect(rewriteDeclarations(dir)).rejects.toThrow(
      'Unresolved declaration specifier ./missing'
    )
  })
})
