import { existsSync } from 'node:fs'
import { default as ts } from 'typescript'
import { dirname, extname, join, resolve } from 'node:path'
import { readFile, readdir, writeFile } from 'node:fs/promises'

/**
 * Rewrite extensionless relative module specifiers in a declaration tree.
 *
 * @param directory - Directory containing emitted declaration files.
 */
export async function rewriteDeclarations(directory: string): Promise<void> {
  const entries = await readdir(directory, { withFileTypes: true })
  for (const entry of entries) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) {
      await rewriteDeclarations(path)
    } else if (entry.isFile() && entry.name.endsWith('.d.ts')) {
      const content = await readFile(path, 'utf8')
      const source = ts.createSourceFile(path, content, ts.ScriptTarget.Latest, true)
      const edits: { start: number; end: number; value: string }[] = []
      /**
       * Visit module specifiers without changing unrelated string literals.
       *
       * @param node - Syntax node to inspect.
       */
      function visit(node: ts.Node): void {
        let specifier: ts.Expression | undefined
        if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
          specifier = node.moduleSpecifier
        } else if (
          ts.isImportEqualsDeclaration(node) &&
          ts.isExternalModuleReference(node.moduleReference)
        ) {
          specifier = node.moduleReference.expression
        } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
          specifier = node.argument.literal
        } else if (ts.isModuleDeclaration(node) && ts.isStringLiteral(node.name)) {
          specifier = node.name
        }
        if (specifier && ts.isStringLiteral(specifier)) {
          const value = specifier.text
          if (
            value === '.' ||
            value === '..' ||
            value.startsWith('./') ||
            value.startsWith('../')
          ) {
            const target = resolve(dirname(path), value)
            const extension = extname(value)
            const knownExtensions = ['.js', '.mjs', '.cjs', '.json', '.ts', '.mts', '.cts']
            if (knownExtensions.includes(extension)) {
              const declarationExtension =
                extension === '.mjs' ? '.d.mts' : extension === '.cjs' ? '.d.cts' : '.d.ts'
              const declaration = target.slice(0, -extension.length) + declarationExtension
              if (!existsSync(target) && !existsSync(declaration)) {
                throw new Error(`Unresolved declaration specifier ${value} in ${path}`)
              }
            } else {
              const suffix =
                !value.endsWith('/') &&
                value !== '.' &&
                value !== '..' &&
                existsSync(`${target}.d.ts`)
                  ? '.js'
                  : existsSync(join(target, 'index.d.ts'))
                    ? `${value.endsWith('/') ? '' : '/'}index.js`
                    : undefined
              if (!suffix) throw new Error(`Unresolved declaration specifier ${value} in ${path}`)
              edits.push({ start: specifier.end - 1, end: specifier.end - 1, value: suffix })
            }
          }
        }
        ts.forEachChild(node, visit)
      }
      visit(source)
      let rewritten = content
      for (const edit of edits.reverse()) {
        rewritten = rewritten.slice(0, edit.start) + edit.value + rewritten.slice(edit.end)
      }
      if (rewritten !== content) await writeFile(path, rewritten)
    }
  }
}
