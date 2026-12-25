import { resolve } from 'node:path'
import { rewriteDeclarations } from './rewrite_declarations'

rewriteDeclarations(resolve(__dirname, '../dist')).catch((error: unknown) => {
  console.error(error)
  process.exitCode = 1
})
