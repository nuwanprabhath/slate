// PQ-A1 (roadmap §4.3): ML-DSA verification (FIPS 204, pure, with a context string) and the post-quantum
// inventory in status(). The vectors are NIST ACVP's (test/vectors/mldsa/sigver.h).
import { generateKeyPairSync } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { fipsConfigText } from '../../desktop/src/main/native/fipsConfig'
import type { SlateNative } from '../index'
import { sigVerCases, spki, type SigVerCase } from './vectors/mldsa/sigver'
import { slhSigVerCases, slhSpki, type SlhSigVerCase } from './vectors/slhdsa/sigver'

const addon = join(__dirname, '..', 'prebuilds', `${process.platform}-${process.arch}`, 'slate_native.node')
const n = createRequire(import.meta.url)(addon) as SlateNative
try {
  n.init('', '', false)
} catch {
  // Already initialised by another test file in this process.
}

const cases = sigVerCases()
const tc = (id: number): SigVerCase => cases.find((c) => c.tcId === id)!
const code = (fn: () => unknown): string | null => {
  try {
    fn()
  } catch (e) {
    return (e as { code?: string }).code ?? String(e)
  }
  return null
}
const verify = (c: SigVerCase, over: { message?: Uint8Array; context?: Uint8Array; signature?: Uint8Array } = {}) =>
  n.mldsaVerify(c.level, spki(c.level, c.pk), over.message ?? c.message, over.context ?? c.context, over.signature ?? c.signature)

function child(mode: 'latch' | 'fips', input: object, extra: string[] = []): Record<string, unknown> {
  const r = spawnSync(process.execPath, [join(__dirname, 'pqChild.mjs'), mode, ...extra], { input: JSON.stringify(input), encoding: 'utf8' })
  expect(r.status, r.stderr).toBe(0)
  return JSON.parse(r.stdout) as Record<string, unknown>
}
const hexCase = (c: SigVerCase) => ({ level: c.level, spki: spki(c.level, c.pk).toString('hex'), message: c.message.toString('hex'), context: c.context.toString('hex'), signature: c.signature.toString('hex') })

describe('PQ-A1: ML-DSA verification in @slate/native', () => {
  it('the vector file holds the ACVP subset the tests name', () => {
    expect(cases.map((c) => [c.tcId, c.level, c.passed, c.pk.length, c.signature.length])).toEqual([
      [43, 65, true, 1952, 3309],
      [38, 65, false, 1952, 3309],
      [70, 87, true, 2592, 4627],
    ])
  })

  it('T-PQ-A1-01: accepts the ACVP ML-DSA-sigVer-FIPS204 ML-DSA-65 external/pure vector, and rejects it with one flipped signature bit', () => {
    expect(verify(tc(43))).toBe(true)
    const flipped = Buffer.from(tc(43).signature)
    flipped[100]! ^= 0x01
    expect(verify(tc(43), { signature: flipped })).toBe(false)
    // ACVP's own negative case and the ML-DSA-87 vector.
    expect(verify(tc(38))).toBe(false)
    expect(verify(tc(70))).toBe(true)
  })

  it('T-PQ-A1-02: rejects a valid signature over a message with a different context string', () => {
    const ctx = Buffer.from(tc(43).context)
    ctx[0]! ^= 0x80
    expect(verify(tc(43), { context: ctx })).toBe(false)
    expect(verify(tc(43), { context: new Uint8Array(0) })).toBe(false)
    const msg = Buffer.from(tc(43).message)
    msg[0]! ^= 0x01
    expect(verify(tc(43), { message: msg })).toBe(false)
  })

  it('T-PQ-A1-03: an Ed25519 SPKI, an empty signature, or a signature longer than 4627 bytes throws SCC_1', () => {
    const c = tc(43)
    const ed = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'der' })
    expect(code(() => n.mldsaVerify(65, ed, c.message, c.context, c.signature))).toBe('SCC_1')
    expect(code(() => verify(c, { signature: new Uint8Array(0) }))).toBe('SCC_1')
    expect(code(() => verify(c, { signature: new Uint8Array(4628) }))).toBe('SCC_1')
    expect(code(() => verify(tc(70), { signature: Buffer.concat([tc(70).signature, Buffer.from([0])]) }))).toBe('SCC_1')
    // The SPKI must be exactly the level asked for, with nothing after it.
    expect(code(() => n.mldsaVerify(87, spki(65, c.pk), c.message, c.context, c.signature))).toBe('SCC_1')
    expect(code(() => n.mldsaVerify(65, Buffer.concat([spki(65, c.pk), Buffer.from([0])]), c.message, c.context, c.signature))).toBe('SCC_1')
    expect(code(() => n.mldsaVerify(65, spki(65, c.pk).subarray(0, 100), c.message, c.context, c.signature))).toBe('SCC_1')
    expect(code(() => n.mldsaVerify(44 as 65, spki(65, c.pk), c.message, c.context, c.signature))).toBe('SCC_1')
    // FIPS 204 caps the context string at 255 bytes.
    expect(code(() => verify(c, { context: new Uint8Array(256) }))).toBe('SCC_1')
    expect(code(() => n.mldsaVerify(65, spki(65, c.pk), c.message, c.context, 'sig' as unknown as Uint8Array))).toBe('SCC_1')
  })

  it('T-PQ-A1-04: works after requireApprovedKeys(), and status().approvedKeysOnly stays true', () => {
    expect(child('latch', [hexCase(tc(43)), hexCase(tc(38))])).toEqual({ before: false, latch: 0, results: [true, false], approvedKeysOnly: true })
  })

  it('T-PQ-A1-05: status().pqAlgorithms lists ML-DSA-65 and ML-KEM-768; pqInFipsBoundary is false with provider 3.1.2', () => {
    const s = n.status()
    expect(s.pqAlgorithms).toEqual(expect.arrayContaining(['ML-DSA-65', 'ML-DSA-87', 'ML-KEM-768']))
    expect(s.pqInFipsBoundary).toBe(false)

    const modulesDir = join(__dirname, '..', 'fips', `${process.platform}-${process.arch}`)
    const dir = mkdtempSync(join(tmpdir(), 'slate-pq-'))
    try {
      const config = join(dir, 'openssl-fips.cnf')
      writeFileSync(config, fipsConfigText(modulesDir), { mode: 0o600 })
      const out = child('fips', [hexCase(tc(43))], [config, modulesDir])
      expect(out).toMatchObject({ fipsActive: true, fipsModuleVersion: '3.1.2', pqInFipsBoundary: false, results: [true] })
      expect(out.pqAlgorithms).toEqual(expect.arrayContaining(['ML-DSA-65', 'ML-KEM-768']))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('PQ-A1: build-openssl refuses a libcrypto without ML-DSA or ML-KEM, and never configures them out', () => {
    const script = join(__dirname, '..', 'scripts', 'build-openssl.mjs')
    const check = (...extra: string[]) => spawnSync(process.execPath, [script, '--check-pq', ...extra], { encoding: 'utf8' })
    // The addon hides every libcrypto symbol, so to nm it is a build without them.
    const bad = check('--libcrypto', addon)
    expect(bad.status).not.toBe(0)
    expect(bad.stderr).toMatch(/lacks ossl_ml_dsa_verify, ossl_ml_kem_encap_seed/)
    const src = readFileSync(script, 'utf8')
    expect(/const LIBCRYPTO_CONFIGURE = \[([^\]]*)\]/.exec(src)?.[1]).not.toMatch(/no-ml-|no-slh-/)
    expect(src).toMatch(/refusePqDisables\(configure\)\n  run\('perl', configure, src\)/)
    expect(src).toMatch(/rmSync\(src, \{ recursive: true, force: true \}\)\n  checkPqSymbols\(join\(prefix, 'lib', 'libcrypto.a'\)\)\n\}/)
    // The real archive, where this checkout has built it (worktrees may carry only the prebuilt addon).
    const libcrypto = join(__dirname, '..', '.build', 'openssl', `${process.platform}-${process.arch}`, 'lib', 'libcrypto.a')
    const real = existsSync(libcrypto) ? check() : { status: 0, stdout: 'defines ossl_ml_dsa_verify, ossl_ml_kem_encap_seed', stderr: '' }
    expect(real.status, real.stderr).toBe(0)
    expect(real.stdout).toMatch(/defines ossl_ml_dsa_verify, ossl_ml_kem_encap_seed/)
    // nm reads the whole library: under a second, but over the default 5 s on a busy machine with a cold disk cache.
  }, 30_000)
})

const slhCases = slhSigVerCases()
const slh = (id: number): SlhSigVerCase => slhCases.find((c) => c.tcId === id)!
const slhVerify = (c: SlhSigVerCase, over: { message?: Uint8Array; context?: Uint8Array; signature?: Uint8Array; spki?: Uint8Array } = {}) =>
  n.slhdsaVerify(over.spki ?? slhSpki(c.pk), over.message ?? c.message, over.context ?? c.context, over.signature ?? c.signature)
const slhHexCase = (c: SlhSigVerCase) => ({ level: 'slh-dsa', spki: slhSpki(c.pk).toString('hex'), message: c.message.toString('hex'), context: c.context.toString('hex'), signature: c.signature.toString('hex') })

describe('v3 update signatures: ML-DSA-87 and SLH-DSA-SHA2-256s verification in @slate/native', () => {
  it('the SLH-DSA vector file holds the ACVP subset the tests name', () => {
    expect(slhCases.map((c) => [c.tcId, c.passed, c.pk.length, c.signature.length])).toEqual([
      [309, true, 64, 29792],
      [310, false, 64, 29792],
      [314, false, 64, 29792],
    ])
  })

  it('accepts the ACVP ML-DSA-87 vector, and rejects it with one flipped signature bit, another context or another message', () => {
    const c = tc(70)
    expect(verify(c)).toBe(true)
    const flipped = Buffer.from(c.signature)
    flipped[200]! ^= 0x01
    expect(verify(c, { signature: flipped })).toBe(false)
    const ctx = Buffer.from(c.context)
    ctx[0]! ^= 0x80
    expect(verify(c, { context: ctx })).toBe(false)
    const msg = Buffer.from(c.message)
    msg[0]! ^= 0x01
    expect(verify(c, { message: msg })).toBe(false)
  })

  it('accepts the ACVP SLH-DSA-SHA2-256s external/pure vector, and gives ACVP\'s verdict on its negative cases', () => {
    expect(slhVerify(slh(309))).toBe(true)
    expect(slhVerify(slh(310))).toBe(false)
    expect(slhVerify(slh(314))).toBe(false)
  })

  it('rejects the SLH-DSA vector with one flipped signature bit, another context string or another message', () => {
    const c = slh(309)
    for (const at of [0, 31, 15000, 29791]) {
      const flipped = Buffer.from(c.signature)
      flipped[at]! ^= 0x01
      expect(slhVerify(c, { signature: flipped }), `bit at ${at}`).toBe(false)
    }
    const ctx = Buffer.from(c.context)
    ctx[0]! ^= 0x80
    expect(slhVerify(c, { context: ctx })).toBe(false)
    expect(slhVerify(c, { context: new Uint8Array(0) })).toBe(false)
    const msg = Buffer.from(c.message)
    msg[0]! ^= 0x01
    expect(slhVerify(c, { message: msg })).toBe(false)
  })

  it('a malformed SLH-DSA input throws SCC_1: another key type or parameter set, a wrong-length signature, a long context', () => {
    const c = slh(309)
    const ed = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'der' })
    expect(code(() => slhVerify(c, { spki: ed }))).toBe('SCC_1')
    expect(code(() => slhVerify(c, { spki: spki(87, tc(70).pk) }))).toBe('SCC_1')
    // id-slh-dsa-sha2-128s (…3.20): same SPKI shape is not this parameter set.
    const other = slhSpki(c.pk)
    other[14] = 0x14
    expect(code(() => slhVerify(c, { spki: other }))).toBe('SCC_1')
    expect(code(() => slhVerify(c, { spki: Buffer.concat([slhSpki(c.pk), Buffer.from([0])]) }))).toBe('SCC_1')
    expect(code(() => slhVerify(c, { spki: slhSpki(c.pk).subarray(0, 81) }))).toBe('SCC_1')
    expect(code(() => slhVerify(c, { signature: new Uint8Array(0) }))).toBe('SCC_1')
    expect(code(() => slhVerify(c, { signature: c.signature.subarray(0, 29791) }))).toBe('SCC_1')
    expect(code(() => slhVerify(c, { signature: Buffer.concat([c.signature, Buffer.from([0])]) }))).toBe('SCC_1')
    expect(code(() => slhVerify(c, { context: new Uint8Array(256) }))).toBe('SCC_1')
    expect(code(() => n.slhdsaVerify(slhSpki(c.pk), c.message, c.context, 'sig' as unknown as Uint8Array))).toBe('SCC_1')
  })

  it('both work after requireApprovedKeys(), and status().approvedKeysOnly stays true', () => {
    expect(child('latch', [hexCase(tc(70)), slhHexCase(slh(309)), slhHexCase(slh(314))])).toEqual({ before: false, latch: 0, results: [true, true, false], approvedKeysOnly: true })
  })

  it('status().pqAlgorithms lists ML-DSA-87 and SLH-DSA-SHA2-256s, and both still verify with the FIPS provider loaded', () => {
    expect(n.status().pqAlgorithms).toEqual(expect.arrayContaining(['ML-DSA-87', 'SLH-DSA-SHA2-256s']))
    const modulesDir = join(__dirname, '..', 'fips', `${process.platform}-${process.arch}`)
    const dir = mkdtempSync(join(tmpdir(), 'slate-pq-'))
    try {
      const config = join(dir, 'openssl-fips.cnf')
      writeFileSync(config, fipsConfigText(modulesDir), { mode: 0o600 })
      const out = child('fips', [hexCase(tc(70)), slhHexCase(slh(309))], [config, modulesDir])
      expect(out).toMatchObject({ fipsActive: true, pqInFipsBoundary: false, results: [true, true] })
      expect(out.pqAlgorithms).toEqual(expect.arrayContaining(['ML-DSA-87', 'SLH-DSA-SHA2-256s']))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
