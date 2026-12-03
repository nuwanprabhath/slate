// compactNotes: the open notes closed in closeOpenServices' order, compacted, and reopened; refused during a vault
// change or with too little disk; a held sync pause carried over the reopen.
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { KeyHandle } from '@slate/native'
import { LoroDoc } from 'loro-crdt'
import { DocStore } from '../store'
import { VaultBusy } from '../vault/busy'
import { Locked, type KeyRing } from '../vault/keyring'
import { compactNotes, CompactWhileMigrating, type CompactNotesDeps } from './compactNotes'
import { NotEnoughSpace, OtherProgramHasNotesOpen } from './migrateToEncrypted'
import { openDatabase } from './openDatabase'
import { testKey } from './testModule'

let dir = ''
let file = ''
let calls: string[]
let store: DocStore | null

function update(text: string): Uint8Array {
  const doc = new LoroDoc()
  doc.getText('t').insert(0, text)
  const out = doc.export({ mode: 'update' })
  doc.free()
  return out
}

function fakeSync(paused: boolean) {
  return {
    isPaused: paused,
    pause: async () => {
      calls.push('pause')
    },
    start: () => {
      calls.push('start')
    },
  }
}

/** The open notes over a real DocStore on `file`; closing records closeOpenServices' steps. */
function openNotes(keyRing: KeyRing | null, key: KeyHandle | null, paused = false) {
  store = new DocStore(file, { key, compact: false })
  return {
    keyRing,
    sync: fakeSync(paused),
    muteEvents: () => calls.push('mute'),
    stopSync: async () => {
      calls.push('stop sync')
    },
    closeWatch: () => calls.push('close watch'),
    closeDatabases: () => {
      calls.push('close databases')
      store?.close()
      store = null
    },
  }
}

function deps(over: Partial<CompactNotesDeps> & { keyRing?: KeyRing | null; key?: KeyHandle | null; paused?: boolean } = {}): CompactNotesDeps {
  const keyRing = over.keyRing ?? null
  const key = over.key ?? null
  const svc = openNotes(keyRing, key, over.paused)
  return {
    busy: new VaultBusy(),
    migrating: () => false,
    notesOpen: () => true,
    services: () => svc,
    dbFile: () => file,
    flush: async () => {
      calls.push('flush')
    },
    stopMcp: async () => {
      calls.push('stop mcp')
    },
    startMcp: async () => {
      calls.push('start mcp')
    },
    reopen: (ring, f) => {
      calls.push(`reopen ${ring === keyRing ? 'same ring' : 'other ring'} ${f === file ? 'same file' : f}`)
      store = new DocStore(f, { key, compact: false })
      return { sync: fakeSync(false) }
    },
    ...over,
  }
}

function seed(key: KeyHandle | null): void {
  const s = new DocStore(file, { key, compact: false })
  s.append('page:kept', update('kept words'))
  for (let i = 0; i < 100; i++) s.append('page:gone', new Uint8Array(3000))
  s.remove('page:gone')
  s.close()
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'slate-compact-notes-'))
  file = join(dir, 'slate.db')
  calls = []
  store = null
})
afterEach(() => {
  store?.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('compactNotes', () => {
  it('closes the notes in order, compacts, reopens on the same file and starts sync and MCP again', async () => {
    seed(null)
    const report = await compactNotes(deps())
    expect(calls).toEqual(['stop mcp', 'flush', 'mute', 'stop sync', 'close watch', 'close databases', 'reopen same ring same file', 'start', 'start mcp'])
    expect(report.after).toBeLessThan(report.before)
    expect(store!.load('page:kept')).toHaveLength(1)
  })

  it('compacts an encrypted database with the ring\'s database key, and hands the same ring back', async () => {
    const key = testKey()
    file = join(dir, 'slate-abcd1234.db')
    seed(key)
    const keyRing = { get: (name: string) => (name === 'lk' ? key : (() => { throw new Error(name) })()) } as unknown as KeyRing
    const report = await compactNotes(deps({ keyRing, key }))
    expect(report.after).toBeLessThan(report.before)
    expect(calls).toContain('reopen same ring same file')
    expect(store!.load('page:kept')).toHaveLength(1)
  })

  it('holds a sync pause again on the reopened service, before it starts', async () => {
    seed(null)
    await compactNotes(deps({ paused: true }))
    expect(calls.slice(-3)).toEqual(['pause', 'start', 'start mcp'])
  })

  it('does not pause a sync nobody paused', async () => {
    seed(null)
    await compactNotes(deps())
    expect(calls).not.toContain('pause')
  })

  it('refuses while a vault change runs or a migration waits, closing nothing', async () => {
    seed(null)
    const busy = new VaultBusy()
    let refused: unknown
    await busy.run(async () => {
      refused = await compactNotes(deps({ busy })).catch((e: unknown) => e)
    })
    expect(refused).toBeInstanceOf(CompactWhileMigrating)
    store?.close()
    await expect(compactNotes(deps({ migrating: () => true }))).rejects.toBeInstanceOf(CompactWhileMigrating)
    expect(calls).toEqual([])
  })

  it('refuses once a lock has begun, closing nothing: a lock already past its first step would never close the reopened notes', async () => {
    seed(null)
    // runLock sets `locking` before it awaits the windows' flush, and closes the services it read before that await.
    await expect(compactNotes(deps({ notesOpen: () => false }))).rejects.toBeInstanceOf(Locked)
    expect(calls).toEqual([])
    expect(store!.load('page:kept')).toHaveLength(1)
  })

  it('refuses with too little free disk, closing nothing', async () => {
    seed(null)
    await expect(compactNotes(deps({ freeBytes: () => 1024 }))).rejects.toBeInstanceOf(NotEnoughSpace)
    expect(calls).toEqual([])
    expect(store!.load('page:kept')).toHaveLength(1)
  })

  it('reopens the notes, with sync and MCP, when the compaction fails', async () => {
    seed(null)
    const d = deps({ paused: true })
    let other: ReturnType<typeof openDatabase> | null = null
    // Another program (slate-mcp) holds the file once the app's own connections have closed.
    const flush = async () => {
      calls.push('flush')
      other = openDatabase(file, null)
      other.exec('BEGIN IMMEDIATE')
    }
    try {
      await expect(compactNotes({ ...d, flush })).rejects.toBeInstanceOf(OtherProgramHasNotesOpen)
    } finally {
      const o = other as ReturnType<typeof openDatabase> | null
      o?.exec('ROLLBACK')
      o?.close()
    }
    expect(calls.slice(-4)).toEqual(['reopen same ring same file', 'pause', 'start', 'start mcp'])
    expect(store!.load('page:kept')).toHaveLength(1)
    expect(readdirSync(dir).filter((n) => n.includes('.compact.'))).toEqual([])
  })
})
