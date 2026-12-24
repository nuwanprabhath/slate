import { execFileSync, spawnSync } from 'node:child_process'
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, type KeyObject } from 'node:crypto'
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { FAKE_ED25519_PKCS8_B64 } from './fakeHybridKey'
import {
  HYBRID3_ALG,
  HYBRID_ALG,
  PINNED_UPDATE_KEYS,
  V2_ROLLOVER_KEY,
  artifactMessage,
  manifestMessage,
  pinnedKeyId,
  verifyDetached,
  type Hybrid3UpdateKey,
  type HybridUpdateKey,
  type PinnedUpdateKey,
} from './signature'
import { createUpdateVerifier } from './verifier'

// The release workflow's signer (scripts/sign-update.mjs) and the app's verifier must agree byte for byte.
// The signer runs under this runtime (Electron's Node, BoringSSL), which signs ML-DSA-65 and ML-DSA-87 from a
// seed-form PKCS#8 key but has no SLH-DSA, so the SLH-DSA component goes through SLATE_OPENSSL: the OpenSSL 3.5
// command the native build makes beside libcrypto. The release job runs it under Node 24 (OpenSSL 3.5), which
// signs all of them itself.
const SCRIPT = join(__dirname, '..', '..', '..', '..', '..', 'scripts', 'sign-update.mjs')
const SIGNATURE_TS = join(__dirname, 'signature.ts')
/** packages/native/scripts/build-openssl.mjs builds it with libcrypto; the main-process tests already need that build. */
const OPENSSL = join(__dirname, '..', '..', '..', '..', 'native', '.build', 'openssl', `${process.platform}-${process.arch}`, 'bin', 'openssl')

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'slate-sign-'))
  dirs.push(dir)
  return dir
}

function release() {
  const dir = tempDir()
  const deb = Buffer.from('deb bytes')
  const sha = createHash('sha512').update(deb).digest('base64')
  writeFileSync(join(dir, 'Slate-0.2.0-linux-amd64.deb'), deb)
  writeFileSync(join(dir, 'latest-linux.yml'), `version: 0.2.0\nfiles:\n  - url: Slate-0.2.0-linux-amd64.deb\n    sha512: ${sha}\n    size: ${deb.length}\n`)
  writeFileSync(join(dir, 'slate-sbom.cdx.json'), '{"bomFormat":"CycloneDX"}')
  return { dir, sha }
}

const spkiB64 = (k: KeyObject) => createPublicKey(k).export({ type: 'spki', format: 'der' }).toString('base64')
const pkcs8Pem = (k: KeyObject) => k.export({ type: 'pkcs8', format: 'pem' }).toString()

interface SigningKeys {
  /** The v1 pin: Ed25519 alone. */
  v1: PinnedUpdateKey
  hybrid: HybridUpdateKey
  v3: Hybrid3UpdateKey
  edPrivatePem: string
  mlPrivatePem: string
  ml87PrivatePem: string
  slhPrivatePem: string
}

/** A fresh SLH-DSA-SHA2-256s key from the native build's OpenSSL (neither BoringSSL nor Node 22 makes one): PKCS#8 PEM and SPKI. */
function slhdsaKey(): { pem: string; spkiB64: string } {
  const pem = execFileSync(OPENSSL, ['genpkey', '-algorithm', 'SLH-DSA-SHA2-256s'], { encoding: 'utf8' })
  return { pem, spkiB64: execFileSync(OPENSSL, ['pkey', '-pubout', '-outform', 'DER'], { input: pem }).toString('base64') }
}

function keysFrom(ed: KeyObject, ml: KeyObject, ml87: KeyObject = mldsaKey(87), slh = slhdsaKey()): SigningKeys {
  const ed25519Pem = createPublicKey(ed).export({ type: 'spki', format: 'pem' }).toString()
  return {
    v1: { alg: 'ed25519', publicKeyPem: ed25519Pem },
    hybrid: { alg: HYBRID_ALG, ed25519Pem, mldsa65SpkiB64: spkiB64(ml) },
    v3: { alg: HYBRID3_ALG, ed25519Pem, mldsa87SpkiB64: spkiB64(ml87), slhdsaSpkiB64: slh.spkiB64 },
    edPrivatePem: pkcs8Pem(ed),
    mlPrivatePem: pkcs8Pem(ml),
    ml87PrivatePem: pkcs8Pem(ml87),
    slhPrivatePem: slh.pem,
  }
}

/**
 * A fresh ML-DSA key as seed-only PKCS#8 (RFC 9881: the OID 2.16.840.1.101.3.4.3.18 for ML-DSA-65 or .19 for
 * ML-DSA-87, then [0] and the 32-byte seed), the one private-key form both BoringSSL and OpenSSL read; @types/node has
 * no 'ml-dsa-65' key type yet.
 */
function mldsaKey(level: 65 | 87 = 65): KeyObject {
  const prefix = Buffer.from(`3034020100300b06096086480165030403${level === 65 ? '12' : '13'}04228020`, 'hex')
  return createPrivateKey({ key: Buffer.concat([prefix, randomBytes(32)]), format: 'der', type: 'pkcs8' })
}

function keys(): SigningKeys {
  return keysFrom(generateKeyPairSync('ed25519').privateKey, mldsaKey())
}

const edB64 = (pem: string) => createPublicKey(pem).export({ type: 'spki', format: 'der' }).toString('base64')

/**
 * signature.ts itself with its keys swapped for `pin`'s (the v3 pin and V2_ROLLOVER_KEY), so the signer reads the
 * file's real shape. `v2` defaults to `pin.hybrid`.
 */
function pinnedSource(pin: { hybrid: HybridUpdateKey; v3: Hybrid3UpdateKey }): string {
  const real = PINNED_UPDATE_KEYS.find((k): k is Hybrid3UpdateKey => k.alg === HYBRID3_ALG)
  if (!real) throw new Error('signature.ts pins no v3 key')
  const text = readFileSync(SIGNATURE_TS, 'utf8')
  for (const part of [edB64(real.ed25519Pem), real.mldsa87SpkiB64, real.slhdsaSpkiB64, V2_ROLLOVER_KEY.mldsa65SpkiB64]) expect(text).toContain(part)
  // Both hybrid keys share the maintainer's Ed25519 key; a test pin may give each its own.
  const [v3Part, v2Part] = text.split('export const V2_ROLLOVER_KEY')
  expect(v2Part).toBeDefined()
  const v3Text = v3Part!.replaceAll(edB64(real.ed25519Pem), edB64(pin.v3.ed25519Pem)).replace(real.mldsa87SpkiB64, pin.v3.mldsa87SpkiB64).replace(real.slhdsaSpkiB64, pin.v3.slhdsaSpkiB64)
  const v2Text = v2Part!.replaceAll(edB64(V2_ROLLOVER_KEY.ed25519Pem), edB64(pin.hybrid.ed25519Pem)).replace(V2_ROLLOVER_KEY.mldsa65SpkiB64, pin.hybrid.mldsa65SpkiB64)
  return `${v3Text}export const V2_ROLLOVER_KEY${v2Text}`
}

type SignerKeys = Pick<SigningKeys, 'edPrivatePem' | 'mlPrivatePem' | 'ml87PrivatePem' | 'slhPrivatePem'>
const signerEnv = (k: SignerKeys, extra: Record<string, string> = {}) => ({
  ...process.env,
  ELECTRON_RUN_AS_NODE: '1',
  SLATE_OPENSSL: OPENSSL,
  SLATE_UPDATE_SIGNING_KEY: k.edPrivatePem,
  SLATE_UPDATE_SIGNING_KEY_MLDSA: k.mlPrivatePem,
  SLATE_UPDATE_SIGNING_KEY_MLDSA87: k.ml87PrivatePem,
  SLATE_UPDATE_SIGNING_KEY_SLHDSA: k.slhPrivatePem,
  ...extra,
})

function run(dir: string, k: SignerKeys, pinned: string, extra: Record<string, string> = {}) {
  const pinnedFile = join(tempDir(), 'pinned.ts')
  writeFileSync(pinnedFile, pinned)
  return spawnSync(process.execPath, [SCRIPT, dir, '--pinned', pinnedFile], { env: signerEnv(k, extra), encoding: 'utf8' })
}

type Signed = ReturnType<typeof release> & { k: SigningKeys; out: ReturnType<typeof run> }
let signed: Signed | undefined
afterAll(() => {
  if (signed) rmSync(signed.dir, { recursive: true, force: true })
})

/** A copy of one release signed with every key: SLH-DSA takes seconds to sign, so the tests that only read the result share it. */
function signedRelease(): Signed {
  if (!signed) {
    const made = release()
    const k = keys()
    const out = run(made.dir, k, pinnedSource(k))
    const dir = mkdtempSync(join(tmpdir(), 'slate-signed-'))
    cpSync(made.dir, dir, { recursive: true })
    signed = { ...made, dir, k, out }
  }
  const dir = tempDir()
  cpSync(signed.dir, dir, { recursive: true })
  return { ...signed, dir }
}

const signatureFiles = (dir: string) => readdirSync(dir).filter((n) => n.endsWith('.sig'))

describe('scripts/sign-update.mjs', () => {
  it('writes .sig files the app verifies: the feed, each artefact and the SBOM', () => {
    const { dir, sha, k, out } = signedRelease()
    expect(out.status, out.stderr).toBe(0)
    const feed = readFileSync(join(dir, 'latest-linux.yml'))
    expect(() => verifyDetached(manifestMessage('latest-linux.yml', feed), readFileSync(join(dir, 'latest-linux.yml.sig'), 'utf8'), [k.v1])).not.toThrow()
    const debSig = readFileSync(join(dir, 'Slate-0.2.0-linux-amd64.deb.sig'), 'utf8')
    expect(JSON.parse(debSig)).toMatchObject({ alg: 'ed25519' })
    expect(() => verifyDetached(artifactMessage('Slate-0.2.0-linux-amd64.deb', sha), debSig, [k.v1])).not.toThrow()
    const sbom = readFileSync(join(dir, 'slate-sbom.cdx.json'))
    const sbomSha = createHash('sha512').update(sbom).digest('base64')
    expect(() => verifyDetached(artifactMessage('slate-sbom.cdx.json', sbomSha), readFileSync(join(dir, 'slate-sbom.cdx.json.sig'), 'utf8'), [k.v1])).not.toThrow()
  })

  it('refuses without a key, with a key the app does not pin, and when a file does not match its feed', () => {
    const k = keys()
    const a = release()
    expect(run(a.dir, { ...k, edPrivatePem: '' }, pinnedSource(k)).status).not.toBe(0)
    const b = release()
    const unpinned = run(b.dir, k, pinnedSource(keys()))
    expect(unpinned.status).not.toBe(0)
    expect(unpinned.stderr).toMatch(/not pinned/)
    const c = release()
    writeFileSync(join(c.dir, 'Slate-0.2.0-linux-amd64.deb'), 'tampered')
    const mismatch = run(c.dir, k, pinnedSource(k))
    expect(mismatch.status).not.toBe(0)
    expect(mismatch.stderr).toMatch(/sha512/)
  })
  it('review F5: refuses a feed whose entries it cannot read, instead of skipping the check', () => {
    const k = keys()
    const a = release()
    const feed = join(a.dir, 'latest-linux.yml')
    // Same data, keys in another order: the url/sha512 pairing no longer matches.
    writeFileSync(feed, `version: 0.2.0\nfiles:\n  - sha512: ${a.sha}\n    url: Slate-0.2.0-linux-amd64.deb\n    size: 9\n`)
    const out = run(a.dir, k, pinnedSource(k))
    expect(out.status).not.toBe(0)
    expect(out.stderr).toMatch(/entries/)
    const b = release()
    writeFileSync(join(b.dir, 'latest-linux.yml'), 'version: 0.2.0\nfiles: []\n')
    expect(run(b.dir, k, pinnedSource(k)).status).not.toBe(0)
  })

  it('T-PQ-A3-01: signs a release with both files, and signature.ts verifies each .pq.sig with the pinned hybrid key', () => {
    const { dir, sha, k, out } = signedRelease()
    expect(out.status, out.stderr).toBe(0)
    const names = ['latest-linux.yml', 'Slate-0.2.0-linux-amd64.deb', 'slate-sbom.cdx.json']
    expect(signatureFiles(dir).sort()).toEqual(names.flatMap((n) => [`${n}.pq.sig`, `${n}.pq3.sig`, `${n}.sig`]).sort())
    const message = (name: string) => {
      const bytes = readFileSync(join(dir, name))
      if (name === 'latest-linux.yml') return manifestMessage(name, bytes)
      return artifactMessage(name, name.endsWith('.deb') ? sha : createHash('sha512').update(bytes).digest('base64'))
    }
    const keyId = pinnedKeyId(k.hybrid)
    for (const name of names) {
      const pq = readFileSync(join(dir, `${name}.pq.sig`), 'utf8')
      expect(Object.keys(JSON.parse(pq) as object)).toEqual(['format', 'version', 'alg', 'keyId', 'sig'])
      expect(verifyDetached(message(name), pq, [k.hybrid]), name).toBe(keyId)
      // The v1 file is still there for clients up to 0.3.x, and it is not a hybrid file.
      expect(verifyDetached(message(name), readFileSync(join(dir, `${name}.sig`), 'utf8'), [k.v1]), name).toMatch(/^[0-9a-f]{16}$/)
    }
    // Another hybrid key does not verify what this one signed.
    expect(() => verifyDetached(message('latest-linux.yml'), readFileSync(join(dir, 'latest-linux.yml.pq.sig'), 'utf8'), [keys().hybrid])).toThrow(/not pinned/)
  })

  it('T-PQ-A3-02: an ML-DSA key that is not the pinned hybrid key\'s ML-DSA half, or none, exits non-zero and writes no signature', () => {
    const k = keys()
    const other = keys()
    // The Ed25519 half is pinned, but beside another ML-DSA key.
    const a = release()
    const mismatched = run(a.dir, k, pinnedSource({ ...k, hybrid: { ...k.hybrid, mldsa65SpkiB64: other.hybrid.mldsa65SpkiB64 } }))
    expect(mismatched.status).not.toBe(0)
    expect(mismatched.stderr).toMatch(/ML-DSA-65 public key .* is not pinned/)
    expect(signatureFiles(a.dir)).toEqual([])
    // Both halves are pinned, but in two different hybrid keys.
    const b = release()
    const split = run(b.dir, k, `${pinnedSource({ ...k, hybrid: { ...k.hybrid, mldsa65SpkiB64: other.hybrid.mldsa65SpkiB64 } })}\n${pinnedSource({ ...k, hybrid: { ...other.hybrid, mldsa65SpkiB64: k.hybrid.mldsa65SpkiB64 } })}`)
    expect(split.status).not.toBe(0)
    expect(signatureFiles(b.dir)).toEqual([])
    // No ML-DSA key at all: never a v1-only release.
    const c = release()
    const missing = run(c.dir, { ...k, mlPrivatePem: '' }, pinnedSource(k))
    expect(missing.status).not.toBe(0)
    expect(missing.stderr).toMatch(/SLATE_UPDATE_SIGNING_KEY_MLDSA is empty/)
    expect(signatureFiles(c.dir)).toEqual([])
    // An Ed25519 key where the ML-DSA key belongs.
    const d = release()
    const wrongType = run(d.dir, { ...k, mlPrivatePem: k.edPrivatePem }, pinnedSource(k))
    expect(wrongType.status).not.toBe(0)
    expect(wrongType.stderr).toMatch(/not ml-dsa-65/)
    expect(signatureFiles(d.dir)).toEqual([])
    // The app's own pinned key file refuses a generated key.
    const e = release()
    const real = spawnSync(process.execPath, [SCRIPT, e.dir], {
      env: signerEnv(k),
      encoding: 'utf8',
    })
    expect(real.status).not.toBe(0)
    expect(real.stderr).toMatch(/not pinned/)
    expect(existsSync(join(e.dir, 'latest-linux.yml.pq.sig'))).toBe(false)
  })

  it('T-PQ-A3-03: the v1 .sig files are byte-identical to the v0.3.0 signer\'s for the same input and key', () => {
    const fixture = JSON.parse(readFileSync(join(__dirname, 'fixtures', 'sign-update-v0.3.0.json'), 'utf8')) as { inputs: Record<string, string>; sigs: Record<string, string> }
    const dir = tempDir()
    for (const [name, text] of Object.entries(fixture.inputs)) writeFileSync(join(dir, name), text)
    const ed = createPrivateKey({ key: Buffer.from(FAKE_ED25519_PKCS8_B64, 'base64'), format: 'der', type: 'pkcs8' })
    const k = keysFrom(ed, mldsaKey())
    const out = run(dir, k, pinnedSource(k))
    expect(out.status, out.stderr).toBe(0)
    expect(Object.keys(fixture.sigs).sort()).toEqual(Object.keys(fixture.inputs).map((n) => `${n}.sig`).sort())
    for (const [name, text] of Object.entries(fixture.sigs)) expect(readFileSync(join(dir, name), 'utf8'), name).toBe(text)
    for (const name of Object.keys(fixture.inputs)) expect(existsSync(join(dir, `${name}.pq.sig`)), name).toBe(true)
  })

  it('T-PQ-V3-01: signs every file with a .pq3.sig that signature.ts verifies with the pinned v3 key, all three components bound to it', () => {
    const { dir, sha, k, out } = signedRelease()
    expect(out.status, out.stderr).toBe(0)
    const keyId = pinnedKeyId(k.v3)
    expect(out.stdout).toContain(`v3 key ${keyId} (.pq3.sig)`)
    const deb = 'Slate-0.2.0-linux-amd64.deb'
    const pq3 = readFileSync(join(dir, `${deb}.pq3.sig`), 'utf8')
    expect(JSON.parse(pq3)).toMatchObject({ format: 'slate-update-signature', version: 3, alg: HYBRID3_ALG, keyId })
    expect(Object.keys((JSON.parse(pq3) as { sig: object }).sig)).toEqual(['ed25519', 'mldsa87', 'slhdsa'])
    expect(verifyDetached(artifactMessage(deb, sha), pq3, [k.v3])).toBe(keyId)
    expect(verifyDetached(manifestMessage('latest-linux.yml', readFileSync(join(dir, 'latest-linux.yml'))), readFileSync(join(dir, 'latest-linux.yml.pq3.sig'), 'utf8'), [k.v3])).toBe(keyId)
    // Another v3 key, even with the same Ed25519 and ML-DSA-87 components, does not verify it.
    expect(() => verifyDetached(artifactMessage(deb, sha), pq3, [{ ...k.v3, slhdsaSpkiB64: slhdsaKey().spkiB64 }])).toThrow(/not pinned/)
  }, 60_000)

  it('T-PQ-V3-04: rollover: an install pinning the v2 key updates into the signed release through .pq.sig, one pinning the v3 key through .pq3.sig, and without .pq3.sig only the old one does', async () => {
    const { dir, sha, k, out } = signedRelease()
    expect(out.status, out.stderr).toBe(0)
    const found = { version: '0.2.0', files: [{ url: 'Slate-0.2.0-linux-amd64.deb', sha512: sha, size: 9 }] }
    const install = (pin: PinnedUpdateKey, fetched: string[] = []) =>
      createUpdateVerifier({
        keys: [pin],
        manifestName: 'latest-linux.yml',
        currentVersion: '0.1.0',
        fetchAsset: async (_version, name) => {
          fetched.push(name)
          return existsSync(join(dir, name)) ? readFileSync(join(dir, name)) : null
        },
      })
    for (const [pin, suffix] of [[k.hybrid, '.pq.sig'], [k.v3, '.pq3.sig']] as const) {
      const fetched: string[] = []
      const v = install(pin, fetched)
      await v.artifact(await v.release(found), found.files[0]!)
      expect(fetched.filter((n) => n.endsWith('.sig'))).toEqual([`latest-linux.yml${suffix}`, `Slate-0.2.0-linux-amd64.deb${suffix}`])
    }
    for (const n of readdirSync(dir).filter((f) => f.endsWith('.pq3.sig'))) rmSync(join(dir, n))
    await expect(install(k.hybrid).release(found)).resolves.toBeTruthy()
    await expect(install(k.v3).release(found)).rejects.toThrow(/post-quantum signature missing/)
  }, 60_000)

  it('T-PQ-V3-05: refuses without the ML-DSA-87 or SLH-DSA key, with a key of the wrong type, or with components not pinned as one v3 key, and writes nothing', () => {
    const k = keys()
    const other = keys()
    const cases: Array<[string, SignerKeys, string, RegExp]> = [
      ['no ML-DSA-87 key', { ...k, ml87PrivatePem: '' }, pinnedSource(k), /SLATE_UPDATE_SIGNING_KEY_MLDSA87 is empty/],
      ['no SLH-DSA key', { ...k, slhPrivatePem: '' }, pinnedSource(k), /SLATE_UPDATE_SIGNING_KEY_SLHDSA is empty/],
      ['ML-DSA-65 where ML-DSA-87 belongs', { ...k, ml87PrivatePem: k.mlPrivatePem }, pinnedSource(k), /not ml-dsa-87/],
      ['Ed25519 where SLH-DSA belongs', { ...k, slhPrivatePem: k.edPrivatePem }, pinnedSource(k), /not an SLH-DSA-SHA2-256s private key/],
      ['SLH-DSA key not pinned', k, pinnedSource({ ...k, v3: { ...k.v3, slhdsaSpkiB64: other.v3.slhdsaSpkiB64 } }), /not pinned together/],
      ['ML-DSA-87 key not pinned', k, pinnedSource({ ...k, v3: { ...k.v3, mldsa87SpkiB64: other.v3.mldsa87SpkiB64 } }), /not pinned together/],
      // Both v3 components are pinned, but in two different v3 keys.
      [
        'components split over two keys',
        k,
        `${pinnedSource({ ...k, v3: { ...k.v3, slhdsaSpkiB64: other.v3.slhdsaSpkiB64 } })}\n${pinnedSource({ ...k, v3: { ...k.v3, mldsa87SpkiB64: other.v3.mldsa87SpkiB64 } })}`,
        /not pinned together/,
      ],
    ]
    for (const [name, signer, pinned, why] of cases) {
      const r = release()
      const out = run(r.dir, signer, pinned)
      expect(out.status, name).not.toBe(0)
      expect(out.stderr, name).toMatch(why)
      expect(signatureFiles(r.dir), name).toEqual([])
    }
  }, 60_000)

  it('the SLATE_OPENSSL command gets the SLH-DSA key on stdin only: no signing key reaches its environment', () => {
    const k = keys()
    const r = release()
    const seen = join(tempDir(), 'env.txt')
    const wrapper = join(tempDir(), 'openssl-wrapper.sh')
    writeFileSync(wrapper, `#!/bin/sh\nenv >> '${seen}'\nexec '${OPENSSL}' "$@"\n`, { mode: 0o700 })
    const out = run(r.dir, k, pinnedSource(k), { SLATE_OPENSSL: wrapper })
    expect(out.status, out.stderr).toBe(0)
    const env = readFileSync(seen, 'utf8')
    expect(env).not.toMatch(/SLATE_UPDATE_SIGNING_KEY/)
    for (const pem of [k.edPrivatePem, k.mlPrivatePem, k.ml87PrivatePem, k.slhPrivatePem]) expect(env).not.toContain(pem.split('\n')[1])
  }, 60_000)

  it('T-PQ-V3-05: never publishes without SLH-DSA: a runtime that cannot sign it refuses unless SLATE_OPENSSL names OpenSSL 3.5 or later', () => {
    const k = keys()
    for (const [name, openssl, why] of [
      ['no SLATE_OPENSSL', '', /cannot sign SLH-DSA-SHA2-256s/],
      ['not an OpenSSL command', join(tempDir(), 'no-such-openssl'), /not an OpenSSL command/],
    ] as const) {
      const r = release()
      const out = run(r.dir, k, pinnedSource(k), { SLATE_OPENSSL: openssl })
      expect(out.status, name).not.toBe(0)
      expect(out.stderr, name).toMatch(why)
      expect(signatureFiles(r.dir), name).toEqual([])
    }
  })
})
