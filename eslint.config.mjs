import { configure } from '@nhtio/eslint-config'
import { default as adk } from './eslint-rules/index.mjs'

export default [
  ...configure({
    ignores: [
      '**/docs/api/**/*',
      '**/tsconfig.json',
      '**/docs/**/*.md',
      '**/README.md',
      '**/tmp/**/*',
      // Generated static assets served by VitePress — includes the multi-MB
      // precompiled ADK REPL bundle (docs/public/repl/adk-repl.es.js). Never lint
      // targets, and large enough to crash eslint's parser.
      '**/docs/public/**/*',
      // Claude Code worktrees checked out under .claude/worktrees/ are separate
      // git working trees (their own node_modules/dist/docs builds) — never lint
      // targets for this repo's own lint run.
      '.claude/**/*',
    ],
  }),
  {
    files: ['**/*.{ts,tsx,mts,js,mjs,vue}'],
    rules: {
      'jsdoc/check-tag-names': [
        'error',
        { definedTags: ['typeParam', 'defaultValue', 'warning', 'danger', 'vitest-environment'] },
      ],
    },
  },
  {
    // Test and tooling helpers aren't public API; src keeps the strict rules.
    files: [
      'tests/**',
      'docs/.vitepress/**',
      'bin/**',
      'research/**',
      'eslint-rules/**',
      '*.config.mts',
      '*.config.ts',
    ],
    rules: {
      'jsdoc/require-param': 'off',
      'jsdoc/require-returns': 'off',
      'jsdoc/require-jsdoc': 'off',
      'jsdoc/require-description': 'off',
    },
  },
  {
    // Docs-site components, not library code; SFCs stay the authoring format there.
    files: ['docs/.vitepress/**/*.vue'],
    rules: { '@nht/prefer-programmatic-components': 'off' },
  },
  {
    plugins: { adk },
  },
  {
    // Guard policies apply repo-wide. Carve-outs are declared inline via
    // `// eslint-disable-next-line adk/<rule> -- <reason>` at each exempt site.
    files: ['**/*.{ts,tsx,mts}'],
    rules: {
      'adk/use-is-instance-of': 'error',
      'adk/prefer-is-object': 'error',
      'adk/prefer-is-error': 'error',
      'adk/require-validator-any-required': 'error',
    },
  },
  {
    // Tool-schema-bearing battery families: model-facing `validator.string()` tool-call args are
    // where a silent `''`-rejection footgun actually bites (a model substituting `""` for "I don't
    // want to set this"). Scoped separately from the repo-wide block above — this rule's detection
    // surface (straight-line reassignment tracking, one bounded if-with-no-else, and the
    // ScrapperParamSpec-shaped object-literal pattern-match) is deliberately broader than a simple
    // chain check and is not meant to run repo-wide (e.g. LLM-battery construction-options
    // `validation.ts` schemas are out of scope — see the rule's own header comment).
    files: [
      'src/batteries/tools/**/*.ts',
      'src/batteries/sandbox/**/*.ts',
      'src/batteries/media/**/*.ts',
      'src/batteries/artifacts/**/*.ts',
    ],
    rules: {
      'adk/require-string-empty-disposition': 'error',
    },
  },
  {
    // Functional tests exercise the *public* import surface only. Reaching into `src/lib/`
    // bypasses the barrel boundary — if a symbol is needed in a functional test, it must be
    // exported from a public barrel (`@nhtio/adk/*`). Internal-only primitives stay in unit
    // tests.
    files: ['tests/functional/**/*.{ts,tsx,mts}'],
    rules: {
      'adk/no-src-lib-import-from-functional-tests': 'error',
    },
  },
  {
    // Batteries — barrel imports only (CONTRIBUTING §1). Inside `src/batteries/<battery>/`, a
    // relative specifier is fine for files in the SAME battery, but anything crossing the battery
    // directory boundary (a sibling battery, `src/lib/…`, `src/common.ts`, …) must go through a
    // published barrel (`@nhtio/adk/...`). The aggregator `src/batteries/index.ts` is exempt.
    files: ['src/batteries/**/*.{ts,tsx,mts}'],
    rules: {
      'adk/no-relative-import-from-battery': 'error',
    },
  },
  {
    // Cross-env specs (*.cross.spec.ts) run in BOTH the node and browser projects. They must
    // not import from `node:*` — if they need filesystem / streams / etc., they belong in a
    // `*.node.spec.ts`. Browser-only specs (*.browser.spec.ts) are also forbidden from
    // pulling in node: builtins for symmetry.
    files: ['tests/**/*.cross.spec.ts', 'tests/**/*.browser.spec.ts'],
    rules: {
      'adk/no-node-builtin-from-cross-or-browser-spec': 'error',
    },
  },
]
