import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto'
import { describe, expect, it } from 'vitest'
// @ts-expect-error -- plain JavaScript with no declaration file; the calls below pin its shape
import { confirmations, CONFIRM_MESSAGE, leadKeyProblem, leadPublicKeys, MERGE_MESSAGE, mergeSignatureOk, mergeTrailer, nodeHasMlDsa, signedByLead, signWithAll, unlockedFor } from '../../scripts/agents/review-gate.mjs'
// @ts-expect-error -- plain JavaScript with no declaration file
import { initKey, signAsLead, signUnlockLine } from '../../scripts/agents/unlock.mjs'
// @ts-expect-error -- plain JavaScript with no declaration file
import { approveBuilder } from '../../scripts/agents/sign-mac-build.mjs'
// @ts-expect-error -- plain JavaScript with no declaration file
import { macRecord, readRecord } from '../../scripts/ci/mac-half.mjs'
import { read } from './repo'

type Pair = { publicKey: KeyObject; privateKey: KeyObject }
const mlDsa = nodeHasMlDsa() as boolean
// @types/node may not list the FIPS 204 names yet.
const make = (type: string) => (generateKeyPairSync as unknown as (t: string) => Pair)(type)
const pem = (...pairs: Pair[]) => pairs.map((p) => p.publicKey.export({ type: 'spki', format: 'pem' }).toString()).join('')
const spki = (p: Pair) => p.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
const old = make('ed25519')

describe('the key file as it is until a post-quantum key is pinned', () => {
  it('one Ed25519 key: the signatures of before still count, on any Node', () => {
    const before = sign(null, Buffer.from('m'), old.privateKey).toString('base64')
    expect(signedByLead(pem(old), 'm', before)).toBe(true)
    expect(signWithAll([old.privateKey], 'm')).toBe(before)
    expect(leadKeyProblem(pem(old))).toBeNull()
  })

  it('anything but the lead key types, in order, verifies nothing and says so', () => {
    const signature = signWithAll([old.privateKey], 'm') as string
    const twice = signWithAll([old.privateKey, old.privateKey], 'm') as string
    for (const text of ['', 'x', `${pem(old)}x`, pem(old).replace('MCow', 'MCox'), pem(old, old), pem(old, old, old), pem(make('ed448')), pem(old).replace('-----END PUBLIC KEY-----', '')]) {
      expect(signedByLead(text, 'm', signature), text).toBe(false)
      expect(signedByLead(text, 'm', twice), text).toBe(false)
      expect(() => leadPublicKeys(text) as unknown, text).toThrow()
    }
    expect(leadKeyProblem('x')).toMatch(/does not hold the lead key/)
    expect(leadKeyProblem(null)).toBeNull()
  })

  it('the pinned file holds the lead key types', () => {
    const blocks = read('tools/guards/unlock-key.pub').match(/BEGIN PUBLIC KEY/g)?.length ?? 0
    if (blocks === 1 || mlDsa) expect(leadPublicKeys(read('tools/guards/unlock-key.pub'))).toHaveLength(blocks)
    expect(blocks).toBeGreaterThan(0)
  })
})

it('GitHub checks these with a Node that has ML-DSA', () => {
  expect(mlDsa || !process.env.GITHUB_ACTIONS).toBe(true)
  expect(read('.github/workflows/mac-local.yml')).toMatch(/node-version: 24\n(?:.*\n)*.*mac-half\.mjs accept/)
})

// Only a Node before 24 lacks ML-DSA; GitHub's has it (the test above).
describe.runIf(!mlDsa)('two keys on a Node without ML-DSA', () => {
  it('verify nothing, and the message names the Node that would', () => {
    // An ML-DSA-87 public key's DER; the bytes do not matter to a Node that cannot read them.
    const block = `-----BEGIN PUBLIC KEY-----\n${Buffer.concat([Buffer.from('30820a32300b060960864801650304031303820a2100', 'hex'), Buffer.alloc(2592, 1)]).toString('base64')}\n-----END PUBLIC KEY-----\n`
    const signature = signWithAll([old.privateKey], 'm') as string
    for (const s of [signature, `${signature}.${signature}`]) expect(signedByLead(pem(old) + block, 'm', s)).toBe(false)
    expect(leadKeyProblem(pem(old) + block)).toMatch(/need Node 24/)
  })
})

// Making and using ML-DSA keys needs Node 24, which GitHub runs these with (the test above).
describe.runIf(mlDsa)('two keys: every approval needs both', () => {
  const pq = make(mlDsa ? 'ml-dsa-87' : 'ed25519')
  const [otherEd, otherPq] = [make('ed25519'), make(mlDsa ? 'ml-dsa-87' : 'ed25519')]
  const both = pem(old, pq)
  const by = (...pairs: Pair[]) => (message: string) => signWithAll(pairs.map((p) => p.privateKey), message) as string
  const good = by(old, pq)
  /** Every way to hold less than both signatures. */
  const bad: Record<string, (m: string) => string> = {
    'Ed25519 alone': by(old),
    'ML-DSA alone': by(pq),
    'an empty second part': (m) => `${by(old)(m)}.`,
    'an empty first part': (m) => `.${by(pq)(m)}`,
    'swapped parts': by(pq, old),
    'Ed25519 twice': by(old, old),
    "someone else's ML-DSA": by(old, otherPq),
    "someone else's Ed25519": by(otherEd, pq),
    'a third part': by(old, pq, pq),
    'the ML-DSA part of another message': (m) => `${by(old)(m)}.${by(pq)(`${m}x`)}`,
    'the Ed25519 part of another message': (m) => `${by(old)(`${m}x`)}.${by(pq)(m)}`,
  }

  it('unlock lines, confirmations and merges', () => {
    const at = { branch: 'b', worktree: '/w', firstCommit: 'x' }
    const line = signUnlockLine([old.privateKey, pq.privateKey], 'b', '/w') as string
    expect(unlockedFor(line, at, both)).toBe(true)
    const confirm = CONFIRM_MESSAGE('s', 'h', 'x') as string
    expect(confirmations(`s h x ${good(confirm)}`, both)).toHaveLength(1)
    const merge = (s: string) => mergeSignatureOk({ parents: ['1', '2'], tree: 't', body: `Merge b\n\n${mergeTrailer(s) as string}\n` }, both) as boolean
    const mergeText = MERGE_MESSAGE('1', '2', 't') as string
    expect(merge(good(mergeText))).toBe(true)
    for (const [what, forge] of Object.entries(bad)) {
      expect(unlockedFor(`b /w ${forge('slate-guardrails-unlock v1\nb /w')}`, at, both), what).toBe(false)
      expect(confirmations(`s h x ${forge(confirm)}`, both), what).toHaveLength(0)
      expect(merge(forge(mergeText)), what).toBe(false)
    }
  })

  describe("the record of the maintainer's Mac", () => {
    const of = { repository: 'o/r', commit: 'a'.repeat(40), version: '1.2.3' }
    const text = macRecord({ ...of, files: { 'Slate.dmg': '1', 'Slate.zip': '2', 'latest-mac.yml': '3' }, reports: { 'r.json': '4' } }) as string
    const approve = async (signLead: (m: string) => string, keys = 2) => ((await approveBuilder({ ...of, keys }, (m: string) => Promise.resolve(signLead(m)))) as (r: string) => string)(text)
    const open = (approval: string, publicKey = both) => readRecord({ text, approval, publicKey, ...of }) as object

    it('needs both lead keys over the keys made for the release, and both of those over the record', async () => {
      const approval = await approve(good)
      expect(open(approval)).toMatchObject(of)
      for (const [what, forge] of Object.entries(bad)) await expect(approve(forge).then(open), what).rejects.toThrow(/lead key approved no build/)
      const a = JSON.parse(approval) as { signature: string }
      const [ed, ml] = a.signature.split('.')
      for (const signature of [ed, ml, `${ed!}.`, `${ed!}.${ed!}`, `${ml!}.${ed!}`]) expect(() => open(JSON.stringify({ ...a, signature }))).toThrow(/not signed with the approved key/)
    })

    it('refuses release keys of fewer or other types, even when the lead keys approved them', async () => {
      await expect(approve(good, 1).then(open)).rejects.toThrow(/not of the types/)
      const builder = `${spki(otherEd)}.${spki(otherEd)}`
      const approval = good(`slate-mac-builder v1\n${of.repository} ${of.commit} ${of.version} ${builder}`)
      const signature = by(otherEd, otherEd)(`slate-mac-build v1\n${text}`)
      expect(() => open(JSON.stringify({ builder, approval, signature }))).toThrow(/not of the types/)
    })

    it('fits in the workflow input GitHub takes (65535 characters)', async () => {
      expect((await approve(good)).length).toBeLessThan(30_000)
    })
  })

  it('--init --pq stores a key that signs from the Keychain command, whose line `security` can read', async () => {
    const stored: string[] = []
    const deps = { platform: 'darwin', rotate: false, useFile: false, isTTY: true, exists: () => false, storeKeychain: (input: string) => void stored.push(input), writeFile: () => {}, askPassphrase: () => Promise.resolve('') }
    const pub = (await initKey({ ...deps, type: 'ml-dsa-87', account: 'lead-pq' })) as string
    expect(stored[0]).toMatch(/ -a lead-pq -T "" /)
    expect(stored[0]!.length).toBeLessThan(1000)
    const b64 = / -w (\S+)\n$/.exec(stored[0]!)![1]!
    const oldB64 = Buffer.from(old.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()).toString('base64')
    const asked: string[] = []
    const depsFor = (_: string[], { account }: { account: string }) => ({ platform: 'darwin', useFile: false, account, keychainRead: () => (asked.push(account), account === 'lead' ? oldB64 : b64) })
    expect(signedByLead(pem(old) + pub, 'm', await signAsLead('m', [], { publicKeys: pem(old) + pub, depsFor }))).toBe(true)
    expect(asked).toEqual(['lead', 'lead-pq'])
    // The key in the file is not the stored one: nothing is signed. One pinned key: the second is not asked for.
    await expect(signAsLead('m', [], { publicKeys: both, depsFor })).rejects.toThrow(/not the ones in/)
    asked.length = 0
    expect(signedByLead(pem(old), 'm', await signAsLead('m', [], { publicKeys: pem(old), depsFor }))).toBe(true)
    expect(asked).toEqual(['lead'])
  })
})
