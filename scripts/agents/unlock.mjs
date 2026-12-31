#!/usr/bin/env node
// The lead's tool for guardrail unlocks, run by the maintainer by hand (guard-edits refuses it to
// agents). An unlock line is `<branch> <token> <signature>`: the token is the branch's absolute
// worktree path or its first commit since main, and the signature is over UNLOCK_MESSAGE(branch, token)
// with the lead's private keys: Ed25519, and ML-DSA-87 once tools/guards/unlock-key.pub holds its public
// key too (then every signature needs both, and Node 24.6). They live OUTSIDE the repository:
//
// - macOS: only the login Keychain, item `slate-guardrails` / accounts `lead` and `lead-pq`, created with an empty
//   trusted-application list (`-T ""`), so every read asks the person at the screen. There is no file
//   fallback on macOS: a key file would be readable by any process the user runs (red team G2-10).
// - Linux: ~/.config/slate-release/guardrails.key, encrypted with a passphrase, used only with an
//   explicit --file from an interactive terminal; the passphrase is typed each time.
//
// guard-edits.mjs and merge-wp verify a line against the public key in tools/guards/unlock-key.pub, so
// a line written by anyone without the private key unlocks nothing.
//
//   node scripts/agents/unlock.mjs --init [--file]     make the key pair; refuses if one exists
//   node scripts/agents/unlock.mjs --rotate [--file]   replace the key pair; prints the new public key
//   ... --init|--rotate --pq [--file]                  the same for the ML-DSA-87 pair
//   node scripts/agents/unlock.mjs <branch> <token> [--file]   sign and append the unlock line
import { execFileSync } from 'node:child_process'
import { appendFileSync, chmodSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { ReadStream, WriteStream } from 'node:tty'
import { fileURLToPath } from 'node:url'
import { createPrivateKey, generateKeyPairSync } from 'node:crypto'
import { LEAD_KEY_TYPES, leadPublicKeys, nodeHasMlDsa, signedByLead, signWithAll, UNLOCK_MESSAGE } from './review-gate.mjs'

export const KEYCHAIN_SERVICE = 'slate-guardrails'
export const KEYCHAIN_ACCOUNT = 'lead'
export const KEY_FILE = join(homedir(), '.config', 'slate-release', 'guardrails.key')
/** Where each of LEAD_KEY_TYPES is kept: its Keychain account, and its file outside macOS. */
const STORES = [{ account: KEYCHAIN_ACCOUNT, file: KEY_FILE }, { account: 'lead-pq', file: join(homedir(), '.config', 'slate-release', 'guardrails-pq.key') }]
/** Which key --init and --rotate make. */
export const storeFor = (args) => (args.includes('--pq') ? { ...STORES[1], type: LEAD_KEY_TYPES[1] } : { ...STORES[0], type: LEAD_KEY_TYPES[0] })
/** The key file every signature is checked against: the main checkout's, also when this runs from a worktree. */
export function pinned(here = dirname(fileURLToPath(import.meta.url))) {
  const commonDir = resolve(here, execFileSync('git', ['rev-parse', '--git-common-dir'], { cwd: here, encoding: 'utf8' }).trim())
  return readFileSync(join(dirname(commonDir), 'tools/guards/unlock-key.pub'), 'utf8')
}
/** How many keys a signature needs now. */
export const pinnedKeys = () => leadPublicKeys(pinned()).length

const checkUnlock = (branch, token) => {
  if (/\s/.test(branch) || /\s/.test(token)) throw new Error('branch and token may not contain spaces')
}

/** `<branch> <token> <signature>` signed with the lead's private keys (PEM or KeyObject; one, or a list). */
export function signUnlockLine(privateKeys, branch, token) {
  checkUnlock(branch, token)
  return `${branch} ${token} ${signWithAll([privateKeys].flat(), UNLOCK_MESSAGE(branch, token))}`
}

/**
 * The `security` invocation that stores the key: `security -i` reads its command from stdin, so the
 * private key never appears in any process's argument list (red team G2-11). `-U` (replace) only for
 * --rotate; `-T ""` trusts no application, so every read asks the person. `security -i` cuts a line at 4096 bytes.
 */
export function keychainAddCommand(pemBase64, { rotate, account = KEYCHAIN_ACCOUNT }) {
  const update = rotate ? ' -U' : ''
  const input = `add-generic-password${update} -s ${KEYCHAIN_SERVICE} -a ${account} -T "" -w ${pemBase64}\n`
  if (input.length > 4000) throw new Error('the key is too long for the Keychain command; nothing was stored')
  return { args: ['-i'], input }
}

/**
 * The private key as a KeyObject. macOS: the Keychain only (its dialog is the human step). Elsewhere:
 * the passphrase-protected file, only with --file and a terminal. Never a silent fallback.
 * Dependencies are injected so tools/guards/leadTools.test.ts can run it.
 */
export async function loadSigningKey({ platform, useFile, isTTY, keychainRead, readFile, askPassphrase, account = KEYCHAIN_ACCOUNT, file = KEY_FILE }) {
  if (platform === 'darwin') {
    if (useFile) throw new Error('on macOS the lead key lives only in the Keychain; --file is for Linux')
    let b64
    try {
      b64 = keychainRead()
    } catch (e) {
      throw new Error(`the Keychain did not release the lead key (item ${KEYCHAIN_SERVICE}/${account}): ${e instanceof Error ? e.message.split('\n')[0] : e}. Allow it in the dialog, or run --init once.`)
    }
    return createPrivateKey(Buffer.from(String(b64).trim(), 'base64').toString('utf8'))
  }
  if (!useFile) throw new Error(`outside macOS the lead key is the passphrase-protected ${file}; pass --file to use it`)
  if (!isTTY) throw new Error('the lead key needs an interactive terminal for its passphrase')
  const pem = readFile()
  if (!pem) throw new Error(`no ${file}: run --init --file first`)
  return createPrivateKey({ key: pem, format: 'pem', passphrase: await askPassphrase(`Passphrase for the lead key (${file}): `) })
}

/** The DER of a PKCS#8 ML-DSA-87 key up to its 32-byte seed (RFC 9881's seed-only form). */
const SEED_ONLY = Buffer.from('3034020100300b060960864801650304031304228020', 'hex')
const pemOf = (key, protection = {}) => key.export({ type: 'pkcs8', format: 'pem', ...protection }).toString()
/** The key as PKCS#8 with the seed alone: some Nodes' own export adds the expanded key, too long for the Keychain command. */
const seedOnlyPem = (key) => `-----BEGIN PRIVATE KEY-----\n${Buffer.concat([SEED_ONLY, Buffer.from(key.export({ format: 'jwk' }).priv, 'base64url')]).toString('base64')}\n-----END PRIVATE KEY-----\n`

/** Makes the key pair and stores the private half; returns the public key PEM. Refuses to replace one unless rotating. */
export async function initKey({ platform, rotate, useFile, isTTY, exists, storeKeychain, writeFile, askPassphrase, type = LEAD_KEY_TYPES[0], account = KEYCHAIN_ACCOUNT, node = process.versions.node }) {
  if (type !== LEAD_KEY_TYPES[0] && !nodeHasMlDsa(node)) throw new Error(`the post-quantum key needs Node 24.6 or later; this is Node ${node}`)
  if (exists() && !rotate) throw new Error('a lead key already exists; --rotate replaces it (and every unlock line and confirmation it signed stops counting)')
  if (platform !== 'darwin' && (!useFile || !isTTY)) throw new Error('outside macOS, --init needs --file and an interactive terminal for the passphrase')
  if (platform === 'darwin' && useFile) throw new Error('on macOS the lead key lives only in the Keychain; --file is for Linux')
  const { publicKey, privateKey } = generateKeyPairSync(type)
  if (platform === 'darwin') {
    storeKeychain(keychainAddCommand(Buffer.from(type === LEAD_KEY_TYPES[0] ? pemOf(privateKey) : seedOnlyPem(privateKey)).toString('base64'), { rotate, account }).input)
  } else {
    const passphrase = await askPassphrase('New passphrase for the lead key: ')
    if (passphrase.length < 12 || passphrase !== (await askPassphrase('Again: '))) throw new Error('the passphrases differ or are shorter than 12 characters')
    writeFile(pemOf(privateKey, { cipher: 'aes-256-cbc', passphrase }))
  }
  return publicKey.export({ type: 'spki', format: 'pem' }).toString()
}

/** One line typed at the controlling terminal with echo off. Throws a plain "no terminal" without one. */
export async function askHidden(question) {
  let fd
  try {
    fd = openSync('/dev/tty', 'r+')
  } catch {
    throw new Error('no terminal: run this yourself, in a terminal')
  }
  // A tty.ReadStream goes raw under readline, so the only echo is readline's, which is muted below.
  const input = new ReadStream(fd)
  const output = new WriteStream(fd)
  const rl = createInterface({ input, output, terminal: true })
  let muted = false
  rl._writeToOutput = (s) => {
    if (!muted) output.write(s)
  }
  try {
    const answer = rl.question(question)
    muted = true
    return await answer
  } finally {
    output.write('\n')
    rl.close()
    input.destroy()
  }
}

/** The real dependencies: the `security` CLI, the key file and the terminal. */
export function systemDeps(args, { account, file } = STORES[0]) {
  const keychainArgs = ['-s', KEYCHAIN_SERVICE, '-a', account]
  return {
    account,
    file,
    platform: process.platform,
    useFile: args.includes('--file'),
    rotate: args.includes('--rotate'),
    isTTY: Boolean(process.stdin.isTTY && process.stdout.isTTY) && existsSync('/dev/tty'),
    keychainRead: () => execFileSync('security', ['find-generic-password', ...keychainArgs, '-w'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }),
    readFile: () => (existsSync(file) ? readFileSync(file, 'utf8') : null),
    exists: () => {
      if (process.platform !== 'darwin') return existsSync(file)
      try {
        // Without -w this reads the item's attributes only: no secret, no dialog.
        execFileSync('security', ['find-generic-password', ...keychainArgs], { stdio: 'ignore' })
        return true
      } catch {
        return false
      }
    },
    storeKeychain: (input) => execFileSync('security', ['-i'], { input, stdio: ['pipe', 'inherit', 'inherit'] }),
    writeFile: (pem) => {
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
      writeFileSync(file, pem, { mode: 0o600 })
      chmodSync(file, 0o600)
    },
    askPassphrase: askHidden,
  }
}

/** Any program of the same user can send SIGUSR1, and Node then opens its debugger, which reads all of its memory. */
export const refuseDebugger = () => void process.on('SIGUSR1', () => {})

/** `message` signed with the private half of every key in `publicKeys`; throws when a stored key is not the pinned one. */
export async function signAsLead(message, args = [], { publicKeys = pinned(), depsFor = systemDeps } = {}) {
  const keys = []
  for (const store of STORES.slice(0, leadPublicKeys(publicKeys).length)) keys.push(await loadSigningKey(depsFor(args, store)))
  const signature = signWithAll(keys, message)
  if (!signedByLead(publicKeys, message, signature)) throw new Error('the stored keys are not the ones in tools/guards/unlock-key.pub, so nothing was signed. After --init or --rotate, see "Replacing a lead key" in CLAUDE.md')
  return signature
}

/**
 * Signs `message` with the lead keys (merge-wp's confirmations). Asks the person, through the Keychain or a passphrase.
 * Copies of the keys stay in this process's memory: end it soon after.
 */
export async function signWithLeadKey(message, args = []) {
  refuseDebugger()
  return signAsLead(message, args)
}

async function main() {
  refuseDebugger()
  const args = process.argv.slice(2)
  if (args[0] === '--init' || args[0] === '--rotate') {
    const store = storeFor(args)
    const { account, file, type } = store
    const second = type !== LEAD_KEY_TYPES[0]
    const pub = await initKey({ ...systemDeps(args, store), rotate: args[0] === '--rotate', type })
    process.stdout.write(`${process.platform === 'darwin' ? `Private key stored in the login Keychain (${KEYCHAIN_SERVICE} / ${account}); every read asks you.` : `Private key written to ${file} (mode 600, passphrase-protected).`}\n`)
    const where = second ? 'as the second block of tools/guards/unlock-key.pub, after the Ed25519 key' : 'as tools/guards/unlock-key.pub (its first block, when it holds two)'
    const old = args[0] === '--rotate' || second ? ': earlier unlock lines and confirmations stop counting' : ''
    process.stdout.write(`Commit this public key by hand ${where}${old}.\n\n${pub}`)
    return
  }
  const [branch, token] = args.filter((a) => !a.startsWith('--'))
  if (!branch || !token) {
    process.stderr.write('usage: node scripts/agents/unlock.mjs <branch> <absolute worktree path | first commit sha> [--file]\n       node scripts/agents/unlock.mjs --init|--rotate [--pq] [--file]\n')
    process.exit(64)
  }
  const commonDir = resolve(execFileSync('git', ['rev-parse', '--git-common-dir'], { encoding: 'utf8' }).trim())
  checkUnlock(branch, token)
  const line = `${branch} ${token} ${await signAsLead(UNLOCK_MESSAGE(branch, token), args)}`
  appendFileSync(join(commonDir, 'slate-guardrails-unlock'), `${line}\n`)
  process.stdout.write(`Unlocked ${branch} for ${token}.\n`)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    process.stderr.write(`unlock: ${e instanceof Error ? e.message : e}\n`)
    process.exit(1)
  })
}
