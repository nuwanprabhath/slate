#!/usr/bin/env node
// Approves, for one release, the packages the maintainer's Mac is about to build (scripts/mac-local.mjs).
//
//   node --disable-sigusr1 scripts/agents/sign-mac-build.mjs <repository> <commit> <version>
//
// scripts/release.mjs starts it. The flag refuses Node's debugger from the first moment, before refuseDebugger can.
//
// The Keychain asks once, at the start of a release, so that nobody has to wait at the Mac. A process of its own,
// which ends at once, has the lead key sign a new key that counts for this repository, commit and version only. The new
// key never leaves this process: it signs the one record that comes in on stdin when the Mac has passed every check, and
// ends with it.
// Prints `ready`, then the approval. It loads only scripts/agents/ code, because it holds these keys.
import { execFileSync } from 'node:child_process'
import { generateKeyPairSync, sign } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { text } from 'node:stream/consumers'
import { fileURLToPath } from 'node:url'
import { MAC_BUILD_MESSAGE, MAC_BUILDER_MESSAGE } from './review-gate.mjs'
import { refuseDebugger, signWithLeadKey } from './unlock.mjs'

/** Has the lead key sign a new key for this release, and returns what signs its one record. */
export async function approveBuilder({ repository, commit, version }, signLead) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const builder = publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
  const approval = await signLead(MAC_BUILDER_MESSAGE({ repository, commit, version, builder }))
  return (record) => {
    const r = JSON.parse(record)
    if (r.repository !== repository || r.commit !== commit || r.version !== version) throw new Error('the record is not of the release that was approved')
    return JSON.stringify({ builder, approval, signature: sign(null, Buffer.from(MAC_BUILD_MESSAGE(record), 'utf8'), privateKey).toString('base64') })
  }
}

const self = fileURLToPath(import.meta.url)
/** The lead key's signature over a builder message, from a process that ends with it: this one lives for the whole build. */
const signLeadApart = (message) =>
  Promise.resolve(execFileSync(process.execPath, ['--disable-sigusr1', self, '--lead'], { input: message, encoding: 'utf8', stdio: ['pipe', 'pipe', 'inherit'] }))

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(self)) {
  refuseDebugger()
  try {
    if (process.argv[2] === '--lead') {
      const message = await text(process.stdin)
      if (!message.startsWith(MAC_BUILDER_MESSAGE({}).split('\n')[0] + '\n')) throw new Error('that is not the approval of a Mac build')
      process.stdout.write(await signWithLeadKey(message))
    } else {
      const [repository, commit, version] = process.argv.slice(2)
      if (!repository || !/^[0-9a-f]{40}$/.test(commit ?? '') || !version) throw new Error('usage: sign-mac-build.mjs <repository> <commit> <version>')
      const signRecord = await approveBuilder({ repository, commit, version }, signLeadApart)
      process.stdout.write('ready\n')
      // Minutes from now. Not readFileSync(0), which fails on a pipe that is still empty.
      process.stdout.write(`${signRecord(await text(process.stdin))}\n`)
    }
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message.split('\n')[0] : String(error)}\n`)
    process.exit(1)
  }
}
