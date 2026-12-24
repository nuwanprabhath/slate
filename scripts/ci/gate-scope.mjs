#!/usr/bin/env node
// Prints `whole=true` or `whole=false`: whether this CI run is the whole gate or the essentials a merge waits for (lint,
// guards, typecheck, and the unit, main-process and e2e tests on Ubuntu). A release candidate, a push to main and a change
// to INPUTS get the whole gate: macOS, the native module built from source, performance, memory and traced evidence.
// Anything unclear gets it too.
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { realpathSync } from 'node:fs'

/** What only the whole gate checks properly (the native module, encryption at rest, keys and passwords left in memory, performance, CI itself): a folder ends in `/`, a name's start in `*`. */
export const INPUTS = [
  '.github/workflows/',
  'package-lock.json', // Electron, node-gyp, node-addon-api
  'packages/desktop/package.json',
  'packages/desktop/e2e/coredump.linux.ts',
  'packages/desktop/e2e/memory.linux.ts',
  'packages/desktop/e2e/memory.spec.ts',
  'packages/desktop/e2e/memscan.mjs',
  'packages/desktop/e2e/perf*',
  'packages/desktop/e2e/quit-clean.spec.ts',
  'packages/desktop/e2e/spec/perf*',
  'packages/desktop/e2e/vaultScale.ts',
  'packages/desktop/playwright.config.ts',
  'packages/desktop/playwright.linux.config.ts',
  'packages/desktop/src/main/db/',
  'packages/desktop/src/main/hardening.ts',
  'packages/desktop/src/main/index.ts',
  'packages/desktop/src/main/ipcGuard.ts',
  'packages/desktop/src/main/lock.ts',
  'packages/desktop/src/main/memoryProbes.ts',
  'packages/desktop/src/main/native/',
  'packages/desktop/src/main/recoverySave.ts',
  'packages/desktop/src/main/secretStorage.ts',
  'packages/desktop/src/main/testSetup.ts',
  'packages/desktop/src/main/vault/',
  'packages/desktop/src/main/vaultIpc.ts',
  'packages/desktop/src/shared/secret.ts',
  'packages/desktop/vitest.main.config.ts',
  'packages/native/',
  'scripts/build-one2html.mjs',
  'scripts/ci/',
  'vitest.config.ts',
]

export const needsWholeGate = (files) => files.some((f) => INPUTS.some((i) => (i.endsWith('/') ? f.startsWith(i) : i.endsWith('*') ? f.startsWith(i.slice(0, -1)) : f === i)))

/** Whether HEAD, compared with where it left main, gets the whole gate. `git` throws when git fails. */
export function isWhole({ packaging, ref }, git) {
  if (packaging || ref === 'refs/heads/main') return true
  try {
    const head = git('rev-parse', 'HEAD')
    const base = git('merge-base', 'refs/remotes/origin/main', 'HEAD') // in full: a tag could be called origin/main
    if (base === '' || base === head) return true
    // --no-renames: a file moved out of a listed folder counts under its old name too.
    return needsWholeGate(git('diff', '--name-only', '--no-renames', '-z', base, head).split('\0').filter(Boolean))
  } catch {
    return true
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).trim()
  console.log(`whole=${String(isWhole({ packaging: process.env.PACKAGING !== 'false', ref: process.env.GITHUB_REF }, git))}`)
}
