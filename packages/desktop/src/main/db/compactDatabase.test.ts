// Compaction (GDPR-04): the database rewritten as a fresh copy through literal-SQL row copies, never VACUUM (which
// attaches, and the module's authorizer refuses every ATTACH from SQL). Each kind of database, a crash after every
// step, and the refusals.
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { importParts } from '@slate/core'
import type { KeyHandle } from '@slate/native'
import { LoroDoc } from 'loro-crdt'
import { DbBlobStore } from '../blobs'
import { DocStore } from '../store'
import { openDatabase, WrongKey } from './openDatabase'
import { cleanupPlaintext, COMPACT_STEPS, compactDatabase, NotEnoughSpace, OtherProgramHasNotesOpen, recoverCompaction, removeStrayDatabases, UnknownTable } from './migrateToEncrypted'
import { testKey } from './testModule'

const MARKER = 'PRE-0.8-LEFTOVER-5e1b'
const NOTES = 12
let dir = ''
let snaps = ''

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'slate-compact-'))
  snaps = mkdtempSync(join(tmpdir(), 'slate-compact-snap-'))
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
  rmSync(snaps, { recursive: true, force: true })
})

function loroUpdate(text: string): Uint8Array {
  const doc = new LoroDoc()
  doc.getText('t').insert(0, text)
  const out = doc.export({ mode: 'update' })
  doc.free()
  return out
}

const kept = (i: number) => `page:${String(i).padStart(8, '0')}-0000-4000-8000-000000000000`

/**
 * A database as a pre-0.8 device left it: NOTES notes that stay, and a large page holding MARKER deleted on a
 * connection with secure_delete OFF, so its bytes sit in free pages.
 */
function seeded(file: string, key: KeyHandle | null): void {
  const store = new DocStore(file, { key, compact: false })
  for (let i = 0; i < NOTES; i++) store.append(kept(i), loroUpdate(`note ${i}`))
  const filler = 'x'.repeat(3000)
  for (let i = 0; i < 150; i++) store.append('page:doomed', new TextEncoder().encode(`${MARKER} ${i} ${filler}`))
  store.replaceSearchPage({ pageId: kept(0), sectionId: 's', notebookId: 'n' }, [{ boxId: 'b', ord: 0, text: 'note 0' }])
  store.appendAudit({ tool: 'read_page', target: 't', outcome: 'ok' })
  store.close()
  const db = openDatabase(file, key)
  db.pragma('secure_delete = OFF')
  db.prepare('DELETE FROM updates WHERE doc_id = ?').run('page:doomed')
  db.prepare('DELETE FROM doc_heads WHERE doc_id = ?').run('page:doomed')
  db.pragma('wal_checkpoint(TRUNCATE)')
  db.close()
}

const inFiles = (file: string, text: string) => [file, `${file}-wal`, `${file}-shm`].some((f) => existsSync(f) && readFileSync(f).includes(text))

/** Every kept note loads through importParts with its text. */
function expectNotes(file: string, key: KeyHandle | null): void {
  const store = new DocStore(file, { key, compact: false })
  try {
    expect(store.list('page:').filter((id) => id !== 'page:doomed')).toHaveLength(NOTES)
    for (let i = 0; i < NOTES; i++) {
      const doc = new LoroDoc()
      importParts(doc, store.load(kept(i)))
      expect(doc.getText('t').toString()).toBe(`note ${i}`)
      doc.free()
    }
  } finally {
    store.close()
  }
}

const leftovers = (folder: string) => readdirSync(folder).filter((n) => n.includes('.compact.'))

/** The folder as a crash at this instant would leave it on disk, hard links kept as links. */
function snapshot(from: string, to: string): void {
  mkdirSync(to)
  const seen = new Map<number, string>()
  for (const name of readdirSync(from)) {
    const st = statSync(join(from, name))
    if (!st.isFile()) continue
    const first = seen.get(st.ino)
    if (first !== undefined) linkSync(join(to, first), join(to, name))
    else {
      copyFileSync(join(from, name), join(to, name))
      seen.set(st.ino, name)
    }
  }
}

describe('compactDatabase: a plaintext database', () => {
  it('rewrites the file: text deleted with secure_delete off is gone from the file, -wal and -shm, and the file is smaller', () => {
    const file = join(dir, 'slate.db')
    seeded(file, null)
    expect(readFileSync(file).includes(MARKER)).toBe(true)
    const before = statSync(file).size
    const report = compactDatabase({ file, key: null })
    const after = statSync(file).size
    expect(inFiles(file, MARKER)).toBe(false)
    expect(after).toBeLessThan(before)
    expect(report).toEqual({ before, after })
    expect(leftovers(dir)).toEqual([])
    expectNotes(file, null)
    // Opened again in WAL mode, nothing of the deleted page comes back.
    expect(inFiles(file, MARKER)).toBe(false)
  })

  it('keeps every row, the search index, the audit and the AUTOINCREMENT high-water mark', () => {
    const file = join(dir, 'slate.db')
    seeded(file, null)
    const db = openDatabase(file, null)
    const maxId = (db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'updates'").get() as { seq: number }).seq
    db.close()
    compactDatabase({ file, key: null })
    const store = new DocStore(file, { compact: false })
    expect(store.searchRows(null, null).map((r) => r.text)).toEqual(['note 0'])
    expect(store.listAudit()).toHaveLength(1)
    store.append(kept(0), loroUpdate('later'))
    store.close()
    const after = openDatabase(file, null)
    // A new update never reuses an id a reader's cursor may already have passed.
    expect((after.prepare('SELECT max(id) AS id FROM updates').get() as { id: number }).id).toBeGreaterThan(maxId)
    after.close()
  })
})

describe('compactDatabase: an encrypted database', () => {
  it('writes a fresh copy under the same key: smaller, every note loads, and no other key opens it', () => {
    const key = testKey()
    const file = join(dir, 'slate-abcd1234.db')
    seeded(file, key)
    const blobs = openDatabase(file, key)
    new DbBlobStore(blobs).put(new Uint8Array([1, 2, 3]), 'image/png')
    blobs.close()
    const before = statSync(file).size
    compactDatabase({ file, key })
    const after = statSync(file).size
    expect(after).toBeLessThan(before)
    expect(inFiles(file, MARKER)).toBe(false)
    expect(leftovers(dir)).toEqual([])
    expectNotes(file, key)
    const reopened = openDatabase(file, key)
    expect(new DbBlobStore(reopened).list()).toHaveLength(1)
    reopened.close()
    expect(() => openDatabase(file, testKey())).toThrow(WrongKey)
    expect(() => openDatabase(file, null)).toThrow(WrongKey)
  })
})

describe('compactDatabase: a crash after any step leaves usable notes, and the next open removes the temp files', () => {
  for (const kind of ['plaintext', 'encrypted'] as const) {
    for (const step of COMPACT_STEPS) {
      it(`${kind}, crash after ${step}`, () => {
        const key = kind === 'encrypted' ? testKey() : null
        const name = kind === 'encrypted' ? 'slate-abcd1234.db' : 'slate.db'
        const file = join(dir, name)
        seeded(file, key)
        const crashed = join(snaps, step)
        compactDatabase({ file, key, afterStep: (s) => s === step && snapshot(dir, crashed) })
        recoverCompaction(join(crashed, name))
        expect(leftovers(crashed)).toEqual([])
        expectNotes(join(crashed, name), key)
      })
    }
  }

  for (const step of COMPACT_STEPS) {
    it(`a step that throws (${step}) leaves the notes usable and no temp file`, () => {
      const file = join(dir, 'slate.db')
      seeded(file, null)
      expect(() =>
        compactDatabase({
          file,
          key: null,
          afterStep: (s) => {
            if (s === step) throw new Error(`failed at ${step}`)
          },
        }),
      ).toThrow(`failed at ${step}`)
      expect(leftovers(dir)).toEqual([])
      expectNotes(file, null)
    })
  }

  it('a leftover old copy that is still the live file is unlinked, never zeroed', () => {
    const file = join(dir, 'slate.db')
    seeded(file, null)
    linkSync(file, `${file}.compact.old`)
    recoverCompaction(file)
    expect(leftovers(dir)).toEqual([])
    expectNotes(file, null)
  })

  it('removeStrayDatabases treats an encrypted database\'s old copy the same way', () => {
    const key = testKey()
    const file = join(dir, 'slate-abcd1234.db')
    seeded(file, key)
    writeFileSync(join(dir, 'local-keys.json'), JSON.stringify({ db: 'slate-abcd1234.db' }))
    linkSync(file, `${file}.compact.old`)
    removeStrayDatabases(dir)
    expect(leftovers(dir)).toEqual([])
    expectNotes(file, key)
  })
})

describe('compactDatabase: leftovers once the notes are encrypted', () => {
  for (const step of ['copy', 'swap'] as const) {
    it(`cleanupPlaintext removes a plaintext compaction's leftovers (crash after ${step}), and never puts slate.db back`, () => {
      const file = join(dir, 'slate.db')
      seeded(file, null)
      const crashed = join(snaps, step)
      compactDatabase({ file, key: null, afterStep: (s) => s === step && snapshot(dir, crashed) })
      expect(leftovers(crashed).length).toBeGreaterThan(0)
      cleanupPlaintext(crashed, mkdtempSync(join(snaps, 'tmp-')))
      expect(leftovers(crashed)).toEqual([])
      expect(existsSync(join(crashed, 'slate.db'))).toBe(false)
    })
  }
})

describe('compactDatabase: refusals', () => {
  it('refuses with too little free disk, before touching anything', () => {
    const file = join(dir, 'slate.db')
    seeded(file, null)
    const before = readFileSync(file)
    expect(() => compactDatabase({ file, key: null, freeBytes: () => before.length })).toThrow(NotEnoughSpace)
    expect(readFileSync(file).equals(before)).toBe(true)
    expect(leftovers(dir)).toEqual([])
  })

  it('refuses while another program has the notes open', () => {
    const file = join(dir, 'slate.db')
    seeded(file, null)
    const other = openDatabase(file, null)
    other.exec('BEGIN IMMEDIATE')
    try {
      expect(() => compactDatabase({ file, key: null })).toThrow(OtherProgramHasNotesOpen)
    } finally {
      other.exec('ROLLBACK')
      other.close()
    }
    expect(leftovers(dir)).toEqual([])
    expectNotes(file, null)
  })

  it('refuses a table it does not know how to copy, rather than drop it', () => {
    const file = join(dir, 'slate.db')
    seeded(file, null)
    const db = openDatabase(file, null)
    db.exec('CREATE TABLE unknown_extra (x)')
    db.close()
    expect(() => compactDatabase({ file, key: null })).toThrow(UnknownTable)
    expect(leftovers(dir)).toEqual([])
    expect(readFileSync(file).includes(MARKER)).toBe(true)
  })
})
