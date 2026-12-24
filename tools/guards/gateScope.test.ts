import { spawnSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
// @ts-expect-error -- plain JavaScript with no declaration file; the calls below pin its shape
import { INPUTS, isWhole, needsWholeGate } from '../../scripts/ci/gate-scope.mjs'
import { INPUTS as BUILD_INPUTS } from '../../scripts/ci/native-cache-key.mjs'
import { exists } from './repo'

const merge = { packaging: false, ref: 'refs/heads/ci/merge-x' }
const gitWith = (files: string[], base = 'b') => (...args: string[]) => (args[0] === 'rev-parse' ? 'h' : args[0] === 'merge-base' ? base : files.join('\0'))

describe('whether a CI run is the whole gate', () => {
  it('is for everything that decides the native build, and each path it lists exists', () => {
    for (const file of BUILD_INPUTS as string[]) expect(needsWholeGate([file.includes('.') ? file : `${file}/x`]), file).toBe(true)
    for (const file of ['package-lock.json', '.github/workflows/verify.yml', 'packages/native/test/kat.c', 'packages/desktop/src/main/db/openDatabase.ts', 'packages/desktop/src/main/native/launch.ts', 'packages/desktop/src/main/vault/fipsProfile.ts', 'packages/desktop/src/main/lock.ts', 'packages/desktop/src/main/hardening.ts', 'packages/desktop/e2e/memory.linux.ts', 'packages/desktop/src/shared/secret.ts', 'packages/desktop/e2e/perf-vault-scale.spec.ts', 'packages/desktop/e2e/perfCpu.ts', 'packages/desktop/e2e/spec/perf.spec.ts']) expect(needsWholeGate(['README.md', file]), file).toBe(true)
    for (const path of INPUTS as string[]) {
      if (path.endsWith('*')) expect(readdirSync(dirname(path)).some((f) => f.startsWith(basename(path).slice(0, -1))), path).toBe(true)
      else expect(exists(path), path).toBe(true)
    }
  })

  it('is the essentials only when git answered and nothing listed changed', () => {
    const plain = gitWith(['README.md', 'packages/editor/src/index.ts', 'packages/native-notes.md'])
    expect(isWhole(merge, plain)).toBe(false)
    expect(isWhole(merge, gitWith(['README.md', 'packages/native/src/binding.cc']))).toBe(true)
    // A package, a push to main, no base to compare with, and a git that fails.
    expect(isWhole({ ...merge, packaging: true }, plain)).toBe(true)
    expect(isWhole({ ...merge, ref: 'refs/heads/main' }, plain)).toBe(true)
    expect(isWhole(merge, gitWith([], 'h'))).toBe(true)
    expect(isWhole(merge, gitWith([], ''))).toBe(true)
    expect(isWhole(merge, () => { throw new Error('no such ref') })).toBe(true)
  })

  it('is a release unless it is told it is not', () => {
    const run = (env: Record<string, string>) => spawnSync(process.execPath, [join(process.cwd(), 'scripts/ci/gate-scope.mjs')], { encoding: 'utf8', env: { PATH: process.env.PATH ?? '', ...env } }).stdout
    expect(run({})).toBe('whole=true\n')
    expect(run({ PACKAGING: 'true', GITHUB_REF: 'refs/heads/release/1.0.0' })).toBe('whole=true\n')
  })
})
