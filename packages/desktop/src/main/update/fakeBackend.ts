import { generateKeyPairSync, sign } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { InstallKind } from '../../shared/api'
import { FAKE_MLDSA87_SIGS, FAKE_MLDSA87_SPKI_B64, FAKE_SLHDSA_SIGS, FAKE_SLHDSA_SPKI_B64 } from './fakeHybrid3Key'
import { FAKE_ED25519_PEM, FAKE_ED25519_PKCS8_B64, FAKE_MLDSA65_SIGS, FAKE_MLDSA65_SPKI_B64 } from './fakeHybridKey'
import {
  artifactMessage,
  HYBRID3_ALG,
  hybrid3Message,
  HYBRID_ALG,
  hybridMessage,
  manifestMessage,
  pinnedKeyId,
  type Hybrid3UpdateKey,
  type HybridUpdateKey,
  type PinnedUpdateKey,
} from './signature'
import { PASSWORD_NOT_ACCEPTED } from './platformInstaller'
import type { UpdateBackend } from './updateService'

export const FAKE_VERSION = '9.9.9'
/** E2E launches out/main/index.js directly, where app.getVersion() reports Electron's own version. */
export const FAKE_CURRENT_VERSION = '0.1.0'

/** Long enough for an e2e test to see the progress display. */
const pause = () => new Promise<void>((r) => setTimeout(r, 600))

/**
 * How the fake feed is signed and what the fake run pins, from SLATE_FAKE_UPDATE's suffix. Every feed carries a v2
 * `.pq.sig` and a v3 `.pq3.sig` per file, as a release does. `<kind>` pins the v3 test key; `-badsig` signs with a
 * key that is not pinned; `-nomldsa` strips the ML-DSA signature from both, `-noslhdsa` the SLH-DSA one from the v3 files; `-nopq3` leaves the v3
 * files out (a release made before v3); `-v2pin` pins the v2 test key instead, as an install from 0.4.0 to 0.8.x does.
 */
export type FakeSignature = 'good' | 'unpinned' | 'stripped' | 'no-slhdsa' | 'no-v3' | 'v2-pin'
/**
 * What Install and restart does in a fake run, from the suffix too: `-sudo` asks for a password and takes
 * only `FAKE_SUDO_PASSWORD`, `-installfail` fails the install. With neither it succeeds without one. No fake
 * run quits the app or runs a command.
 */
export type FakeInstall = 'ok' | 'sudo' | 'fail'
const SUFFIX = /-(badsig|nomldsa|noslhdsa|nopq3|v2pin|sudo|installfail)$/

/** The one password the `-sudo` fake accepts. */
export const FAKE_SUDO_PASSWORD = new TextEncoder().encode('sesame')

/** SLATE_FAKE_UPDATE picks the install kind e2e tests exercise (`<kind>` or `<kind>-<suffix>`); any other kind means deb. */
export function fakeInstallKind(value: string): InstallKind {
  const kind = value.replace(SUFFIX, '')
  return kind === 'dmg' || kind === 'auto' || kind === 'manual' ? kind : 'deb'
}

export function fakeInstall(value: string): FakeInstall {
  const m = SUFFIX.exec(value)
  return m?.[1] === 'sudo' ? 'sudo' : m?.[1] === 'installfail' ? 'fail' : 'ok'
}

export function fakeSignature(value: string): FakeSignature {
  const m = SUFFIX.exec(value)
  const modes: Record<string, FakeSignature> = { badsig: 'unpinned', nomldsa: 'stripped', noslhdsa: 'no-slhdsa', nopq3: 'no-v3', v2pin: 'v2-pin' }
  return modes[m?.[1] ?? ''] ?? 'good'
}

/** The test-only v2 hybrid key (fakeHybridKey.ts), trusted only in a `-v2pin` fake run. */
export const FAKE_HYBRID_KEY: HybridUpdateKey = { alg: HYBRID_ALG, ed25519Pem: FAKE_ED25519_PEM, mldsa65SpkiB64: FAKE_MLDSA65_SPKI_B64 }

/** The test-only v3 key (fakeHybrid3Key.ts, same Ed25519 key), trusted only in a fake-feed run. */
export const FAKE_HYBRID3_KEY: Hybrid3UpdateKey = { alg: HYBRID3_ALG, ed25519Pem: FAKE_ED25519_PEM, mldsa87SpkiB64: FAKE_MLDSA87_SPKI_B64, slhdsaSpkiB64: FAKE_SLHDSA_SPKI_B64 }

export const FAKE_FILES = ['mac-arm64.dmg', 'mac-x64.dmg', 'linux-amd64.deb', 'linux-arm64.deb'].map((s) => ({ url: `Slate-${FAKE_VERSION}-${s}`, sha512: 'ZmFrZQ==', size: 0 }))

/** The fake feed's bytes; the precomputed ML-DSA and SLH-DSA signatures cover exactly these. */
export function fakeFeed(): Uint8Array {
  return new TextEncoder().encode(`version: ${FAKE_VERSION}\nfiles:\n${FAKE_FILES.map((f) => `  - url: ${f.url}\n    sha512: ${f.sha512}\n    size: 0\n`).join('')}`)
}

/** Ed25519 by the test key's classical half, base64. */
export function fakeEd25519Sign(message: Uint8Array): string {
  return sign(null, message, { key: Buffer.from(FAKE_ED25519_PKCS8_B64, 'base64'), format: 'der', type: 'pkcs8' }).toString('base64')
}

/** A version 2 (`.pq.sig`) file; a half left out is left out of `sig`, as a stripping attacker would. */
export function pqSigFile(keyId: string, sig: { ed25519?: string; mldsa65?: string }): string {
  return JSON.stringify({ format: 'slate-update-signature', version: 2, alg: HYBRID_ALG, keyId, sig })
}

/** A version 3 (`.pq3.sig`) file; a component left out is left out of `sig`. */
export function pq3SigFile(keyId: string, sig: { ed25519?: string; mldsa87?: string; slhdsa?: string }): string {
  return JSON.stringify({ format: 'slate-update-signature', version: 3, alg: HYBRID3_ALG, keyId, sig })
}

/**
 * For e2e (SLATE_FAKE_UPDATE): always offers 9.9.9 and "downloads" an empty file, never touching the
 * network. Its feed carries `.pq.sig` and `.pq3.sig` files by the test keys, and `keys` is the one the run pins:
 * the e2e run verifies for real against it (ML-DSA and SLH-DSA in the module), as a production build does.
 */
export function fakeBackend(opts: { downloadsDir: string; copy: (text: string) => void; manifestName: string; signature?: FakeSignature; install?: FakeInstall }): UpdateBackend & { keys: PinnedUpdateKey[] } {
  const mode = opts.signature ?? 'good'
  const install = opts.install ?? 'ok'
  const files = FAKE_FILES
  const ed25519Pem = mode === 'unpinned' ? generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString() : FAKE_ED25519_PEM
  const keyId = pinnedKeyId({ ...FAKE_HYBRID_KEY, ed25519Pem })
  const keyId3 = pinnedKeyId({ ...FAKE_HYBRID3_KEY, ed25519Pem })
  const sigFile = (name: string, m: Uint8Array) => {
    const mldsa65 = FAKE_MLDSA65_SIGS[name]
    const halves = { ed25519: fakeEd25519Sign(hybridMessage(keyId, m)), ...(mode === 'stripped' || !mldsa65 ? {} : { mldsa65 }) }
    return new TextEncoder().encode(pqSigFile(keyId, halves))
  }
  const sig3File = (name: string, m: Uint8Array) => {
    const mldsa87 = FAKE_MLDSA87_SIGS[name]
    const slhdsa = FAKE_SLHDSA_SIGS[name]
    const parts = { ed25519: fakeEd25519Sign(hybrid3Message(keyId3, m)), ...(mode === 'stripped' || !mldsa87 ? {} : { mldsa87 }), ...(mode === 'no-slhdsa' || !slhdsa ? {} : { slhdsa }) }
    return new TextEncoder().encode(pq3SigFile(keyId3, parts))
  }
  const feed = fakeFeed()
  const signed: Array<[string, Uint8Array]> = [[opts.manifestName, manifestMessage(opts.manifestName, feed)], ...files.map((f): [string, Uint8Array] => [f.url, artifactMessage(f.url, f.sha512)])]
  const assets = new Map<string, Uint8Array>([[opts.manifestName, feed]])
  for (const [name, m] of signed) {
    assets.set(`${name}.pq.sig`, sigFile(name, m))
    if (mode !== 'no-v3') assets.set(`${name}.pq3.sig`, sig3File(name, m))
  }
  return {
    keys: [mode === 'v2-pin' ? FAKE_HYBRID_KEY : FAKE_HYBRID3_KEY],
    fetchAsset: async (_version, name) => assets.get(name) ?? null,
    check: async () => ({ version: FAKE_VERSION, files }),
    downloadAuto: async (_expected, onProgress) => {
      onProgress(50)
      await pause()
      onProgress(100)
    },
    installAuto: () => {},
    async downloadFile(file, _version, onProgress) {
      const path = join(opts.downloadsDir, file.url)
      // Only this user may read it: e2e runs put the downloads folder in the shared temp directory.
      writeFileSync(path, '', { mode: 0o600 })
      onProgress(50)
      await pause()
      onProgress(100)
      return path
    },
    openPath: async () => {},
    showInFolder: () => {},
    openExternal: () => {},
    copy: opts.copy,
    needsPassword: async () => install === 'sudo',
    stillVerified: async () => true,
    async installDownloaded(_path, { password }) {
      if (install === 'fail') return { ok: false, reason: 'install', message: 'apt-get exited with 100.' }
      if (install === 'sudo' && (password === null || password.length !== FAKE_SUDO_PASSWORD.length || password.some((b, i) => b !== FAKE_SUDO_PASSWORD[i]))) {
        return password === null ? { ok: false, reason: 'password-required', message: '' } : { ok: false, reason: 'password', message: PASSWORD_NOT_ACCEPTED }
      }
      return { ok: true }
    },
    restart: () => {},
    takePreviousInstall: async () => null,
  }
}
