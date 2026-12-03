// What the remote sees of this device (a pseudonymous identity) and forgetting the connection; split from
// syncPrivacy.test.ts, which keeps the consent cases and tables, so the two run on separate workers.
import { describe, expect, it, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync } from 'node:fs'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { PageDoc } from '@slate/core'
import { addTextBox } from '../../../../sync/test/memoryLocal'
import { readSettings, writeSettings } from '../settings'
import type { SyncService } from './syncService'
import { bare, device, drive, git, gitLog, grants, headOrNone, PAGE, remoteFile, ring, useSyncPrivacyWorld } from '../../../test/syncPrivacyWorld'

useSyncPrivacyWorld()

describe('GDPR-03: a pseudonymous identity on the remote', { timeout: 60_000 }, () => {
  it('under strict mode, without a vault, commits as Slate <slate@invalid> with "slate: sync" and names the device by its id', async () => {
    const a = await device('A', { consents: grants('gitSync', 'plaintextSync') })
    await a.service.configure({ provider: 'git', git: git() })
    expect((await a.service.now()).status).toBe('idle-synced')
    expect(gitLog('%an|%ae|%cn|%ce').every((l) => l === 'Slate|slate@invalid|Slate|slate@invalid')).toBe(true)
    expect(gitLog('%s').every((s) => s === 'slate: sync' || s === 'slate: initialise')).toBe(true)
    const record = JSON.parse(remoteFile(`devices/${a.service.deviceId}.json`)) as { name: string }
    expect(record.name).toBe(`Device ${a.service.deviceId.slice(0, 8)}`)
    const everything = execFileSync('git', ['--git-dir', bare, 'log', '-p', '--format=%an %ae %cn %ce %B', 'main']).toString()
    expect(everything).not.toContain('Annas-MacBook-Pro')
    expect(everything).not.toContain(hostname())
    expect(everything).not.toContain(`slate@${a.service.deviceId}.local`)
  })

  it('under strict mode with a vault keeps the neutral author, and the device record names no host', async () => {
    const a = await device('A', { consents: grants('gitSync'), keyRing: ring() })
    await a.service.configure({ provider: 'git', git: git() })
    expect((await a.service.now()).status).toBe('idle-synced')
    expect(gitLog('%an|%ae').every((l) => l === 'Slate|slate@invalid')).toBe(true)
    const names = (await a.service.deviceRecords()).map((r) => r.name)
    expect(names).toEqual([`Device ${a.service.deviceId.slice(0, 8)}`])
  })

  it('with strict mode off and no vault, keeps naming the device as before', async () => {
    const a = await device('A', { strict: false, deviceName: 'A' })
    await a.service.configure({ provider: 'git', git: git() })
    expect((await a.service.now()).status).toBe('idle-synced')
    expect(gitLog('%an')).toContain('Slate (A)')
    expect((await a.service.deviceRecords()).map((r) => r.name)).toEqual(['A'])
  })

  it('switches to the pseudonymous identity at the next run once strict mode is turned on', async () => {
    const a = await device('A', { strict: false, consents: grants('gitSync', 'plaintextSync') })
    await a.service.configure({ provider: 'git', git: git() })
    writeSettings(a.store, { gdprStrictMode: true })
    a.store.append(PAGE, (() => {
      const page = new PageDoc()
      addTextBox(page, 'after strict mode')
      return page.doc.export({ mode: 'update' })
    })())
    expect((await a.service.now()).status).toBe('idle-synced')
    expect(gitLog('%an|%s')[0]).toBe('Slate|slate: sync')
  })

  it('names the OneDrive device record by its id under strict mode', async () => {
    const a = await device('A', { consents: grants('oneDriveSync', 'plaintextSync') })
    await a.service.setEnabled(true)
    const record = JSON.parse(new TextDecoder().decode(drive.files.get(`devices/${a.service.deviceId}.json`))) as { name: string }
    expect(record.name).toBe(`Device ${a.service.deviceId.slice(0, 8)}`)
  })
})

/**
 * The rows half is `DocStore.forgetSync` (workstream D): a git connection's scoped prefix (`git:<url>#<branch>:`) or null
 * for OneDrive, plus a transport observation's remote or null. Here it is a fake on the service's own store.
 */
function fakeForgetSync(service: SyncService) {
  const calls: Array<[string | null, string | null]> = []
  const store = (service as unknown as { store: Record<string, unknown> }).store
  // D's contract: an empty prefix is refused (it would match every key).
  store.forgetSync = vi.fn((prefix: string | null, remote: string | null) => {
    if (prefix === '') throw new Error('forgetSync needs a prefix or null')
    calls.push([prefix, remote])
  })
  return calls
}

describe('GDPR-06: forget this connection', { timeout: 60_000 }, () => {
  it('stops sync, clears both tokens, removes this remote clone and its vault clone, forgets the rows and turns sync off', async () => {
    const a = await device('A', { consents: grants('gitSync', 'plaintextSync') })
    await a.service.configure({ provider: 'git', git: { ...git(), auth: 'token' }, token: 'ghp_secret' })
    expect((await a.service.now()).status).toBe('idle-synced')
    const tokenSecret = (a.service as unknown as { deviceSecret: { set(s: string): Promise<void> } }).deviceSecret
    await tokenSecret.set('gho_device')
    expect(await a.service.gitAuthInfo()).toMatchObject({ hasToken: true, hasDeviceToken: true })
    const clones = readdirSync(a.gitDir).filter((f) => !f.endsWith('.bin'))
    expect(clones.length).toBeGreaterThan(0)
    mkdirSync(join(a.gitDir, `${clones.find((c) => !c.endsWith('.vault'))!}.vault`), { recursive: true })
    const calls = fakeForgetSync(a.service)

    await a.service.forget()

    expect(await a.service.gitAuthInfo()).toMatchObject({ hasToken: false, hasDeviceToken: false })
    expect(readdirSync(a.gitDir).filter((f) => !f.endsWith('.bin'))).toEqual([])
    expect(existsSync(join(a.gitDir, 'token.bin'))).toBe(false)
    expect(existsSync(join(a.gitDir, 'github-device-token.bin'))).toBe(false)
    expect(calls).toEqual([[`git:file://${bare}#main:`, null]])
    expect(readSettings(a.store)).toMatchObject({ syncProvider: null, git: null })
    expect(await a.service.status()).toMatchObject({ enabled: false, status: 'disabled' })
    expect((await a.service.now()).status).toBe('disabled')
  })

  it('names the git transport observation to forget for a network remote', async () => {
    const a = await device('A', { consents: grants('gitSync', 'plaintextSync') })
    writeSettings(a.store, { syncProvider: 'git', git: { remoteUrl: 'git@github.com:me/notes.git', branch: 'main', auth: 'system' } })
    const calls = fakeForgetSync(a.service)
    await a.service.forget()
    expect(calls).toEqual([['git:git@github.com:me/notes.git#main:', 'git-ssh:github.com']])
  })

  it('forgets OneDrive by its unprefixed rows and each OneDrive host observation', async () => {
    const a = await device('A', { consents: grants('oneDriveSync', 'plaintextSync') })
    await a.service.setEnabled(true)
    const calls = fakeForgetSync(a.service)
    await a.service.forget()
    expect(calls.length).toBeGreaterThan(0)
    expect(calls.every(([prefix, remote]) => prefix === null && remote !== null && remote.startsWith('onedrive:'))).toBe(true)
    expect(readSettings(a.store).syncProvider).toBeNull()
    expect((await a.service.status()).enabled).toBe(false)
  })

  it('can be configured again after forgetting', async () => {
    const a = await device('A', { consents: grants('gitSync', 'plaintextSync') })
    await a.service.configure({ provider: 'git', git: git() })
    fakeForgetSync(a.service)
    await a.service.forget()
    await a.service.configure({ provider: 'git', git: git() })
    expect((await a.service.now()).status).toBe('idle-synced')
  })
})

describe('whilePaused', { timeout: 60_000 }, () => {
  it('runs no sync inside, and leaves a pause the caller did not make in place', async () => {
    const a = await device('A', { strict: false })
    await a.service.configure({ provider: 'git', git: git() })
    const head = headOrNone()
    await a.service.pause()
    const inside = await a.service.whilePaused(async () => {
      a.store.append(PAGE, (() => {
        const page = new PageDoc()
        addTextBox(page, 'during the pause')
        return page.doc.export({ mode: 'update' })
      })())
      return a.service.now()
    })
    expect(inside.status).toBe('idle-synced')
    expect(headOrNone()).toBe(head)
    // The migration's pause still holds after the inner one ended.
    await a.service.now()
    expect(headOrNone()).toBe(head)
    a.service.resume()
    expect((await a.service.now()).status).toBe('idle-synced')
    expect(headOrNone()).not.toBe(head)
  })

  it('nests: the service resumes only when the outermost one ends, and also after a throw', async () => {
    const a = await device('A', { strict: false })
    await a.service.configure({ provider: 'git', git: git() })
    const head = headOrNone()
    const edit = () => a.store.append(PAGE, (() => {
      const page = new PageDoc()
      addTextBox(page, 'nested')
      return page.doc.export({ mode: 'update' })
    })())
    await a.service.whilePaused(async () => {
      await expect(a.service.whilePaused(async () => { throw new Error('inner failed') })).rejects.toThrow('inner failed')
      edit()
      await a.service.now()
      expect(headOrNone()).toBe(head)
    })
    expect((await a.service.now()).status).toBe('idle-synced')
    expect(headOrNone()).not.toBe(head)
  })

  it('forget inside a migration pause leaves that pause in place', async () => {
    const a = await device('A', { consents: grants('gitSync', 'plaintextSync') })
    await a.service.configure({ provider: 'git', git: git() })
    fakeForgetSync(a.service)
    await a.service.pause()
    await a.service.forget()
    writeSettings(a.store, { syncProvider: 'git', git: git() })
    expect(await a.service.now()).toMatchObject({ status: 'disabled' })
    a.service.resume()
    expect((await a.service.now()).status).toBe('idle-synced')
  })
})
