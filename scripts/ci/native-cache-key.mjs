#!/usr/bin/env node
// Prints `key=<cache key>` for the native build that CI's test jobs restore: everything that decides its bytes.
// A shipped package never restores it (docs/release/fast-release/README.md, "Caches").
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
export const INPUTS = [
  'packages/native/deps.lock.json',
  'packages/native/fips-digest.json',
  'packages/native/binding.gyp',
  'packages/native/exports.map',
  'packages/native/package.json',
  'packages/native/scripts',
  'packages/native/src',
  'packages/native/sqlite',
  'scripts/build-one2html.mjs',
  'scripts/ci/native-cache-key.mjs',
]

function filesUnder(root, rel) {
  if (!statSync(join(root, rel)).isDirectory()) return [rel]
  return readdirSync(join(root, rel)).sort().flatMap((n) => filesUnder(root, `${rel}/${n}`))
}

export function cacheKey({ root = ROOT, target, image, toolchain }) {
  if (!image) throw new Error('ImageOS is not set: this runs on a GitHub-hosted runner')
  const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'))
  const nodeGyp = lock.packages['node_modules/node-gyp']?.version
  if (!nodeGyp) throw new Error('package-lock.json has no node_modules/node-gyp')
  const hash = createHash('sha256')
  for (const part of [toolchain, nodeGyp]) hash.update(`${part}\0`)
  for (const file of INPUTS.flatMap((i) => filesUnder(root, i))) hash.update(`${file}\0`).update(createHash('sha256').update(readFileSync(join(root, file))).digest())
  return `native-checks-${target}-${image}-${hash.digest('hex').slice(0, 32)}`
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const toolchain = execFileSync('cc', ['--version'], { encoding: 'utf8' })
  console.log(`key=${cacheKey({ target: `${process.platform}-${process.arch}`, image: process.env.ImageOS, toolchain })}`)
}
