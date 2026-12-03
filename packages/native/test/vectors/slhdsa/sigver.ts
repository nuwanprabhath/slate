// The ACVP SLH-DSA-SHA2-256s sigVer subset in sigver.h, read for the TypeScript tests (native pq.test.ts, desktop
// vault/selftest/vectors.test.ts).
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

export interface SlhSigVerCase {
  tcId: number
  passed: boolean
  pk: Buffer
  message: Buffer
  context: Buffer
  signature: Buffer
}

/** The ACVP cases in sigver.h: `{tcId, passed, pk, message, context, signature}`, hex split over lines. */
export function slhSigVerCases(): SlhSigVerCase[] {
  const src = readFileSync(join(__dirname, 'sigver.h'), 'utf8')
  const body = src.slice(src.indexOf('SLHDSA_SIGVER[] = {'))
  const out: SlhSigVerCase[] = []
  for (const m of body.matchAll(/\{(\d+), ([01]),[^\n]*\n((?:\s*"[0-9a-f]*",?)+)\s*\}/g)) {
    const [pk, message, context, signature] = m[3]!
      .split(',')
      .slice(0, 4)
      .map((f) => Buffer.from([...f.matchAll(/"([0-9a-f]*)"/g)].map((x) => x[1]).join(''), 'hex'))
    out.push({ tcId: Number(m[1]), passed: m[2] === '1', pk: pk!, message: message!, context: context!, signature: signature! })
  }
  return out
}

/** RFC 9909 SubjectPublicKeyInfo: AlgorithmIdentifier id-slh-dsa-sha2-256s (2.16.840.1.101.3.4.3.24), no parameters. */
export function slhSpki(pk: Uint8Array): Buffer {
  return Buffer.concat([Buffer.from('3050300b0609608648016503040318034100', 'hex'), pk])
}
