import { describe, expect, it } from 'vitest'
import { ENCODE_METHOD } from '@nhtio/encoder'
import { SpooledXmlArtifact } from '../../../../src/batteries/artifacts/xml'
import { SpooledToonArtifact } from '../../../../src/batteries/artifacts/toon'
import { SpooledYamlArtifact } from '../../../../src/batteries/artifacts/yaml'
import { SpooledEcmaScriptArtifact } from '../../../../src/batteries/artifacts/ecmascript'
import type { SpoolReader } from '../../../../src/common'

const reader: SpoolReader = {
  line: () => undefined,
  byteLength: () => 0,
  lineCount: () => 0,
  readAll: () => '',
  describe: () => ({ tag: 'test', locator: { callback: (() => 1) as never } }),
}

describe('artifact snapshots', () => {
  it.each([
    ['toon', () => new SpooledToonArtifact(reader)],
    ['yaml', () => new SpooledYamlArtifact(reader)],
    ['xml', () => new SpooledXmlArtifact(reader)],
    ['ecmascript', () => new SpooledEcmaScriptArtifact(reader)],
  ])('rejects function values in %s reader locators', (_name, create) => {
    const artifact = create() as unknown as { [ENCODE_METHOD](): unknown }
    expect(() => artifact[ENCODE_METHOD]()).toThrow('ADK snapshots cannot contain function values')
  })
})
