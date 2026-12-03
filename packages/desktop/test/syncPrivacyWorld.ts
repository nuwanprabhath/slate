// The world the sync privacy tests share (main/sync/syncPrivacy.test.ts, syncPrivacyRemote.test.ts): a bare git
// remote, a fake OneDrive, and devices whose SyncService runs on a real DocStore. Two files so the main-process
// run spreads them over two workers: each case syncs through real git, and in one file they set the layer's wall time.
import { afterEach, beforeEach } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startFakeDrive, type FakeDrive } from '../../sync/test/fakeDrive'
import type { GitSettings } from '../src/shared/api'
import { DISCLOSURES, type ConsentFeature, type Consents } from '../src/shared/privacy/consent'
import { FileBlobStore } from '../src/main/blobs'
import { createAuthService } from '../src/main/onenote/auth'
import { setPrivacySource } from '../src/main/privacy/gate'
import { readSettings, writeSettings } from '../src/main/settings'
import { DocStore } from '../src/main/store'
import { importKey } from './vaultKeys'
import { SCHEDULE_V1 } from '../src/main/vault/suite'
import { KeyRing } from '../src/main/vault/keyring'
import { SyncService, type SyncServiceDeps } from '../src/main/sync/syncService'

export const PAGE = 'page:22222222-2222-4222-8222-222222222222'
const secrets = {
  available: async () => true,
  seal: async (s: string) => Buffer.from(`enc:${s}`),
  open: async (b: Buffer) => ({ plain: b.toString().slice(4), rewrite: false }),
}

/** This case's folder, bare remote and fake OneDrive; set by `useSyncPrivacyWorld`'s beforeEach. */
export let dir: string
export let bare: string
export let drive: FakeDrive
const open: Array<{ service: SyncService; store: DocStore }> = []

export const grants = (...features: ConsentFeature[]): Consents =>
  Object.fromEntries(features.map((f) => [f, { grantedAt: 1, textVersion: DISCLOSURES[f].textVersion, source: 'user' }]))

interface Options {
  consents?: Consents
  strict?: boolean
  keyRing?: KeyRing
  deviceName?: string
  deps?: Partial<SyncServiceDeps>
}

export async function device(name: string, opts: Options = {}) {
  const dbFile = join(dir, `${name}.db`)
  const store = new DocStore(dbFile)
  writeSettings(store, { gdprStrictMode: opts.strict ?? true, consents: opts.consents ?? {} })
  const auth = createAuthService({ clientId: null, cacheFile: join(dir, `${name}.bin`), openBrowser: async () => {}, fake: true })
  // The fake Microsoft sign-in is setup, not what these cases test: since B, signIn asks the global
  // gate for microsoftSignIn, so it runs with that consent and the gate goes back to failing closed.
  setPrivacySource(() => ({ ...readSettings(store), consents: grants('microsoftSignIn') }))
  try {
    await auth.signIn()
  } finally {
    setPrivacySource(() => null)
  }
  const notices: string[] = []
  const service = new SyncService({
    dbFile,
    blobs: new FileBlobStore(join(dir, `${name}-blobs`)),
    auth,
    graphUrl: drive.url,
    gitDir: join(dir, `${name}-git`),
    secrets,
    deviceName: opts.deviceName ?? 'Annas-MacBook-Pro',
    intervalMs: 0,
    emitStatus: () => {},
    emitNotice: (m) => notices.push(m),
    ...(opts.keyRing ? { keyRing: opts.keyRing } : {}),
    ...opts.deps,
  })
  open.push({ service, store })
  return { service, store, notices, auth, gitDir: join(dir, `${name}-git`) }
}

export const git = (): GitSettings => ({ remoteUrl: `file://${bare}`, branch: 'main', auth: 'system' })
export const gitLog = (format: string) => execFileSync('git', ['--git-dir', bare, 'log', `--format=${format}`, 'main']).toString().trim().split('\n')
export const remoteFile = (path: string) => execFileSync('git', ['--git-dir', bare, 'show', `main:${path}`]).toString()
export const headOrNone = () => {
  try {
    return execFileSync('git', ['--git-dir', bare, 'rev-parse', 'main'], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim()
  } catch {
    return null
  }
}
export const ring = () => new KeyRing(importKey(Buffer.alloc(32, 7), 'master'), undefined, SCHEDULE_V1)

/** A fresh folder, bare remote and fake OneDrive for each case, and every device closed after it. */
export function useSyncPrivacyWorld(): void {
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'slate-sync-privacy-'))
    bare = join(dir, 'remote.git')
    execFileSync('git', ['init', '--bare', '--initial-branch=main', bare])
    drive = await startFakeDrive()
  })

  afterEach(async () => {
    for (const d of open.splice(0)) {
      d.service.close()
      d.store.close()
    }
    await drive.close()
    rmSync(dir, { recursive: true, force: true })
  })
}
