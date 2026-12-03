// Signs a release offline: latest-*.yml and every artefact's SHA-512 get three detached signatures, which the app
// verifies before it offers, downloads or installs an update
// (packages/desktop/src/main/update/signature.ts builds the same messages; change both together):
//   <file>.sig      version 1, Ed25519, read by clients up to 0.3.x;
//   <file>.pq.sig   version 2, ml-dsa-65+ed25519, read by clients from 0.4.0 to the last build pinning the v2 key;
//   <file>.pq3.sig  version 3, ml-dsa-87+slh-dsa-sha2-256s+ed25519 (D-13), read by every later client.
// All three are written for every file, so an install pinning any of the keys can update into this release.
//
// Usage: SLATE_UPDATE_SIGNING_KEY="<Ed25519 PKCS#8 PEM>" SLATE_UPDATE_SIGNING_KEY_MLDSA="<ML-DSA-65 PKCS#8 PEM>" \
//        SLATE_UPDATE_SIGNING_KEY_MLDSA87="<ML-DSA-87 PKCS#8 PEM>" SLATE_UPDATE_SIGNING_KEY_SLHDSA="<SLH-DSA-SHA2-256s PKCS#8 PEM>" \
//          [SLATE_OPENSSL=<openssl 3.5+>] node scripts/sign-update.mjs <dir> [--pinned <file>]
// Needs a runtime that signs ML-DSA-65, ML-DSA-87 and SLH-DSA-SHA2-256s with a FIPS 204/205 context (Node >= 24 on
// OpenSSL >= 3.5, as the release job runs). Where node:crypto has no SLH-DSA (Node 22, Electron), SLATE_OPENSSL may
// name an OpenSSL >= 3.5 command that signs the SLH-DSA component instead. Without a working signer for every
// component, or without any of the four keys, it refuses to run rather than publish a release without them.
// Every public key must be in the pinned-keys file (default: signature.ts) in its key's shape: the Ed25519 and
// ML-DSA-65 halves as one v2 key (V2_ROLLOVER_KEY), and the Ed25519, ML-DSA-87 and SLH-DSA components as one v3
// key, so a release is never signed with a key the shipped app would refuse.
import { spawnSync } from 'node:child_process'
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto'
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HYBRID_ALG = 'ml-dsa-65+ed25519'
const HYBRID3_ALG = 'ml-dsa-87+slh-dsa-sha2-256s+ed25519'
const CONTEXT = 'slate-update'
const CONTEXT_BYTES = Buffer.from(CONTEXT, 'utf8')
/** RFC 9909 SubjectPublicKeyInfo prefix of id-slh-dsa-sha2-256s; the 64-byte public key follows. */
const SLHDSA_SPKI_PREFIX = Buffer.from('3050300b0609608648016503040318034100', 'hex')

const args = process.argv.slice(2)
const dir = args[0]
const pinIdx = args.indexOf('--pinned')
const pinnedFile = pinIdx >= 0 ? args[pinIdx + 1] : join(dirname(fileURLToPath(import.meta.url)), '..', 'packages', 'desktop', 'src', 'main', 'update', 'signature.ts')

// Only public data goes here (the messages and public keys for the OpenSSL command); private keys reach it on stdin.
let work = null
const workDir = () => (work ??= mkdtempSync(join(tmpdir(), 'slate-sign-update-')))
const cleanUp = () => {
  if (work) rmSync(work, { recursive: true, force: true })
}

function fail(message) {
  cleanUp()
  console.error(`sign-update: ${message}`)
  process.exit(1)
}

if (!dir) fail('usage: sign-update.mjs <dir> [--pinned <file>]')

// A runtime that cannot sign one of these, or ignores the FIPS 204/205 context, would make signatures the app refuses.
function nodeSigns(type) {
  try {
    const probe = generateKeyPairSync(type)
    const message = Buffer.from('slate-update probe', 'utf8')
    const sig = sign(null, message, { key: probe.privateKey, context: CONTEXT_BYTES })
    return verify(null, message, { key: probe.publicKey, context: CONTEXT_BYTES }, sig) && !verify(null, message, { key: probe.publicKey, context: Buffer.from('another context', 'utf8') }, sig)
  } catch {
    return false
  }
}
const runtime = `this runtime (Node ${process.versions.node}, OpenSSL ${process.versions.openssl})`
for (const type of ['ml-dsa-65', 'ml-dsa-87']) {
  if (!nodeSigns(type)) fail(`${runtime} cannot sign ${type.toUpperCase()} with a context; run the signer under Node >= 24 built against OpenSSL >= 3.5`)
}

function pemFrom(variable) {
  const pem = process.env[variable] ?? ''
  if (!pem.trim()) fail(`${variable} is empty: a release is never published without every signature`)
  return pem
}

function privateKeyFrom(variable, type) {
  const pem = pemFrom(variable)
  let key
  try {
    key = createPrivateKey(pem)
  } catch (err) {
    fail(`${variable} is not a private key this runtime reads: ${err instanceof Error ? err.message : String(err)}`)
  }
  if (key.asymmetricKeyType !== type) fail(`${variable} is ${key.asymmetricKeyType}, not ${type}`)
  return key
}

// The child inherits the environment: without this, all four private keys would reach it there, not just the one on stdin.
const opensslEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('SLATE_UPDATE_SIGNING_KEY')))

/** The OpenSSL command, run with an argument array; `input` (a private key, when there is one) goes on stdin. */
function openssl(cli, argv, input) {
  const r = spawnSync(cli, argv, { input: input ?? '', maxBuffer: 1024 * 1024, env: opensslEnv })
  return r.error ? { status: -1, stdout: Buffer.alloc(0), stderr: Buffer.from(r.error.message) } : r
}

/**
 * Runs the OpenSSL command with the private key on a real pipe as its standard input. Node hands a child a socket for
 * `input`, and Linux refuses to open a socket through /dev/stdin (macOS does not), so a shell pipeline from `cat`
 * gives OpenSSL a pipe(2) instead. The command and its arguments are positional parameters, never shell text.
 */
function opensslKeyOnPipe(cli, argv, pem) {
  return openssl('/bin/sh', ['-c', 'cat | "$0" "$@"', cli, ...argv], pem)
}

/**
 * The SLH-DSA-SHA2-256s signer: node:crypto where it can, else the OpenSSL command in SLATE_OPENSSL. Either way it
 * proves before the first real signature that it signs with this key and honours the context.
 */
function slhdsaSigner() {
  const variable = 'SLATE_UPDATE_SIGNING_KEY_SLHDSA'
  if (nodeSigns('slh-dsa-sha2-256s')) {
    const key = privateKeyFrom(variable, 'slh-dsa-sha2-256s')
    return { spkiDer: createPublicKey(key).export({ type: 'spki', format: 'der' }), sign: (m) => sign(null, m, { key, context: CONTEXT_BYTES }) }
  }
  const cli = process.env.SLATE_OPENSSL ?? ''
  if (!cli) fail(`${runtime} cannot sign SLH-DSA-SHA2-256s; run the signer under Node >= 24 built against OpenSSL >= 3.5, or set SLATE_OPENSSL to an OpenSSL >= 3.5 command`)
  const version = openssl(cli, ['version']).stdout.toString()
  const [, major, minor] = /^OpenSSL (\d+)\.(\d+)\./.exec(version) ?? []
  if (!major || Number(major) < 3 || (Number(major) === 3 && Number(minor) < 5)) fail(`SLATE_OPENSSL (${cli}) is ${version.trim() || 'not an OpenSSL command'}; SLH-DSA needs OpenSSL >= 3.5`)
  const pem = pemFrom(variable)
  const pub = openssl(cli, ['pkey', '-pubout', '-outform', 'DER'], pem)
  const spkiDer = Buffer.from(pub.stdout)
  if (pub.status !== 0 || spkiDer.length !== SLHDSA_SPKI_PREFIX.length + 64 || !spkiDer.subarray(0, SLHDSA_SPKI_PREFIX.length).equals(SLHDSA_SPKI_PREFIX)) {
    fail(`${variable} is not an SLH-DSA-SHA2-256s private key ${cli} reads`)
  }
  const pubFile = join(workDir(), 'slhdsa.spki.der')
  writeFileSync(pubFile, spkiDer)
  let n = 0
  const signWith = (message, context) => {
    const msgFile = join(workDir(), `message-${n++}`)
    writeFileSync(msgFile, message)
    const r = opensslKeyOnPipe(cli, ['pkeyutl', '-sign', '-rawin', '-inkey', '/dev/stdin', '-in', msgFile, '-pkeyopt', `context-string:${context}`], pem)
    if (r.status !== 0) fail(`${cli} could not sign with SLH-DSA: ${r.stderr.toString().trim()}`)
    return { sig: Buffer.from(r.stdout), msgFile }
  }
  const verifies = (msgFile, sig, context) => {
    const sigFile = `${msgFile}.sig`
    writeFileSync(sigFile, sig)
    return openssl(cli, ['pkeyutl', '-verify', '-rawin', '-pubin', '-keyform', 'DER', '-inkey', pubFile, '-in', msgFile, '-sigfile', sigFile, '-pkeyopt', `context-string:${context}`]).status === 0
  }
  const probe = signWith(Buffer.from('slate-update probe', 'utf8'), CONTEXT)
  if (probe.sig.length !== 29792 || !verifies(probe.msgFile, probe.sig, CONTEXT) || verifies(probe.msgFile, probe.sig, 'another context')) {
    fail(`${cli} does not sign SLH-DSA-SHA2-256s with a context`)
  }
  return { spkiDer, sign: (m) => signWith(m, CONTEXT).sig }
}

const privateKey = privateKeyFrom('SLATE_UPDATE_SIGNING_KEY', 'ed25519')
const mldsaKey = privateKeyFrom('SLATE_UPDATE_SIGNING_KEY_MLDSA', 'ml-dsa-65')
const mldsa87Key = privateKeyFrom('SLATE_UPDATE_SIGNING_KEY_MLDSA87', 'ml-dsa-87')
const slhdsa = slhdsaSigner()

const spkiDer = createPublicKey(privateKey).export({ type: 'spki', format: 'der' })
const keyId = createHash('sha256').update(spkiDer).digest('hex').slice(0, 16)
const pinnedText = readFileSync(pinnedFile, 'utf8')
if (!pinnedText.includes(spkiDer.toString('base64'))) fail(`public key ${keyId} is not pinned in ${pinnedFile}`)

// The hybrid keys as signature.ts writes them: `ed25519Pem: '<PEM>',` then each post-quantum SPKI in base64, in
// order. The components must be one key there, not each pinned somewhere.
const Q = `(['"\`])`
const field = (name, n) => `\\s*,\\s*${name}:\\s*${Q}([A-Za-z0-9+/=]+)\\${n}`
const edPinned = (edPem) => edPem.includes(spkiDer.toString('base64'))
const mldsaSpkiDer = createPublicKey(mldsaKey).export({ type: 'spki', format: 'der' })
const v2Pinned = [...pinnedText.matchAll(new RegExp(`ed25519Pem:\\s*${Q}([^'"\`]*)\\1${field('mldsa65SpkiB64', 3)}`, 'g'))].some(
  ([, , edPem, , mldsaB64]) => edPinned(edPem) && mldsaB64 === mldsaSpkiDer.toString('base64'),
)
const hybridKeyId = createHash('sha256').update(spkiDer).update(mldsaSpkiDer).digest('hex').slice(0, 16)
if (!v2Pinned) fail(`ML-DSA-65 public key of hybrid key ${hybridKeyId} is not pinned with Ed25519 key ${keyId} in ${pinnedFile}`)

const mldsa87SpkiDer = createPublicKey(mldsa87Key).export({ type: 'spki', format: 'der' })
const v3Pinned = [...pinnedText.matchAll(new RegExp(`ed25519Pem:\\s*${Q}([^'"\`]*)\\1${field('mldsa87SpkiB64', 3)}${field('slhdsaSpkiB64', 5)}`, 'g'))].some(
  ([, , edPem, , mlB64, , slhB64]) => edPinned(edPem) && mlB64 === mldsa87SpkiDer.toString('base64') && slhB64 === slhdsa.spkiDer.toString('base64'),
)
const v3KeyId = createHash('sha256').update(spkiDer).update(mldsa87SpkiDer).update(slhdsa.spkiDer).digest('hex').slice(0, 16)
if (!v3Pinned) fail(`ML-DSA-87 and SLH-DSA public keys of v3 key ${v3KeyId} are not pinned together with Ed25519 key ${keyId} in ${pinnedFile}`)

const sigFile = (message) =>
  JSON.stringify({ format: 'slate-update-signature', version: 1, alg: 'ed25519', keyId, signature: sign(null, message, privateKey).toString('base64') }) + '\n'
// Each half signs M' = "slate-update/v2|ml-dsa-65+ed25519|" ‖ keyId ‖ "|" ‖ M (signature.ts hybridMessage).
const pqSigFile = (message) => {
  const bound = Buffer.concat([Buffer.from(`slate-update/v2|${HYBRID_ALG}|${hybridKeyId}|`, 'utf8'), message])
  const sig = { ed25519: sign(null, bound, privateKey).toString('base64'), mldsa65: sign(null, bound, { key: mldsaKey, context: CONTEXT_BYTES }).toString('base64') }
  return JSON.stringify({ format: 'slate-update-signature', version: 2, alg: HYBRID_ALG, keyId: hybridKeyId, sig }) + '\n'
}
// Each component signs M' = "slate-update/v3|ml-dsa-87+slh-dsa-sha2-256s+ed25519|" ‖ keyId ‖ "|" ‖ M (hybrid3Message).
const pq3SigFile = (message) => {
  const bound = Buffer.concat([Buffer.from(`slate-update/v3|${HYBRID3_ALG}|${v3KeyId}|`, 'utf8'), message])
  const sig = {
    ed25519: sign(null, bound, privateKey).toString('base64'),
    mldsa87: sign(null, bound, { key: mldsa87Key, context: CONTEXT_BYTES }).toString('base64'),
    slhdsa: slhdsa.sign(bound).toString('base64'),
  }
  return JSON.stringify({ format: 'slate-update-signature', version: 3, alg: HYBRID3_ALG, keyId: v3KeyId, sig }) + '\n'
}
const sha512 = (bytes) => createHash('sha512').update(bytes).digest('base64')

const names = readdirSync(dir).filter((n) => !n.endsWith('.sig') && statSync(join(dir, n)).isFile())
const isFeed = (n) => /^latest(-[a-z0-9]+)?\.yml$/.test(n)

// Every file a feed lists must be the file being signed: catch a stale or swapped artefact here.
for (const feed of names.filter(isFeed)) {
  const text = readFileSync(join(dir, feed), 'utf8')
  const entries = [...text.matchAll(/^\s*-\s+url:\s*['"]?([^'"\n]+?)['"]?\s*\n\s+sha512:\s*['"]?([^'"\n]+?)['"]?\s*$/gm)]
  // A feed in another shape would otherwise skip the check silently.
  const urls = (text.match(/^\s*-?\s*url:/gm) ?? []).length
  if (entries.length === 0 || entries.length !== urls) fail(`${feed}: read ${entries.length} url/sha512 entries of ${urls} url lines`)
  for (const m of entries) {
    const [, url, listed] = m
    if (!names.includes(url)) fail(`${feed} lists ${url}, which is not in ${dir}`)
    if (sha512(readFileSync(join(dir, url))) !== listed) fail(`sha512 of ${url} does not match ${feed}`)
  }
}

// Sign everything before writing anything, so a failure leaves no half-signed release.
const outputs = names.flatMap((name) => {
  const bytes = readFileSync(join(dir, name))
  const head = isFeed(name) ? `slate-update-manifest:v1\n${name}\n` : `slate-update-artifact:v1\n${name}\n${sha512(bytes)}\n`
  const message = isFeed(name) ? Buffer.concat([Buffer.from(head, 'utf8'), bytes]) : Buffer.from(head, 'utf8')
  return [
    [`${name}.sig`, sigFile(message)],
    [`${name}.pq.sig`, pqSigFile(message)],
    [`${name}.pq3.sig`, pq3SigFile(message)],
  ]
})
for (const [file, text] of outputs) writeFileSync(join(dir, file), text)
cleanUp()
console.log(`signed ${names.length} files in ${dir} with key ${keyId} (.sig), hybrid key ${hybridKeyId} (.pq.sig) and v3 key ${v3KeyId} (.pq3.sig)`)
