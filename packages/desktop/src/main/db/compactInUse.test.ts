// Compaction against what the previous release left in use (blast radius of v0.8.2..v0.9.0): every row of a
// database its schema wrote comes back byte for byte (row counts are all compactDatabase verifies itself), a sync
// set up before the rewrite carries on as if nothing happened, and a second program holding the plaintext notes
// the way slate-mcp does (an idle connection, no transaction) stops it before anything changes.
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { KeyHandle } from '@slate/native'
import { PageDoc, withHandles } from '@slate/core'
import { SyncEngine } from '@slate/sync'
import { LoroDoc } from 'loro-crdt'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { importParts } from '@slate/core'
import { memoryDrive } from '../../../../sync/test/memoryDrive'
import { addTextBox, appendText, boxText } from '../../../../sync/test/memoryLocal'
import { BLOB_DATA_TABLE, type BlobStore } from '../blobs'
import { DocStore } from '../store'
import { docStoreLocal } from '../sync/localStore'
import { openDatabase } from './openDatabase'
import { compactDatabase, OtherProgramHasNotesOpen } from './migrateToEncrypted'
import { testKey } from './testModule'

const PAGE = 'page:1b4e28ba-2fa1-4d3b-a3f5-ef19b5a7633b'
let dir = ''

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'slate-compact-inuse-'))
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

const KINDS = [
  { kind: 'plaintext', name: 'slate.db', key: (): KeyHandle | null => null },
  { kind: 'encrypted', name: 'slate-abcd1234.db', key: (): KeyHandle | null => testKey() },
] as const

/** Every table's rows (and the schema's own text and AUTOINCREMENT marks), in a stable order, bytes as hex. */
function dump(file: string, key: KeyHandle | null): Record<string, unknown[]> {
  const db = openDatabase(file, key)
  try {
    const out: Record<string, unknown[]> = {}
    out['sqlite_master'] = db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite\\_autoindex%' ESCAPE '\\' ORDER BY type, name").all()
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{ name: string }>
    // Read through each table's own name, from the schema itself: test code, never shipped.
    for (const { name } of tables) {
      if (name.startsWith('search_')) continue
      const rows = db.prepare(`SELECT ${name === 'search' ? 'rowid, *' : '*'} FROM "${name}"`).raw(true).all() as unknown[][]
      out[name] = rows.map((r) => JSON.stringify(r.map((v) => (v instanceof Uint8Array ? `hex:${Buffer.from(v).toString('hex')}` : v)))).sort()
    }
    out['user_version'] = [db.pragma('user_version', { simple: true })]
    return out
  } finally {
    db.close()
  }
}

function loroUpdate(text: string): Uint8Array {
  const doc = new LoroDoc()
  doc.getText('t').insert(0, text)
  const out = doc.export({ mode: 'update' })
  doc.free()
  return out
}

/** Something in every table DocStore makes (and the encrypted vault's blob_data), deleted rows included. */
function filled(file: string, key: KeyHandle | null): void {
  const store = new DocStore(file, { key, compact: false })
  for (let i = 0; i < 5; i++) store.append(PAGE, loroUpdate(`update ${i}`), i % 2 === 0 ? 'local' : 'remote')
  store.append('notebook:00000000-0000-4000-8000-000000000001', loroUpdate('tree'))
  store.replaceSearchPage({ pageId: PAGE, sectionId: 's', notebookId: 'n' }, [
    { boxId: 'b1', ord: 0, text: 'first box' },
    { boxId: 'b2', ord: 1, text: 'second box' },
  ])
  store.appendAudit({ tool: 'read_page', target: PAGE, outcome: 'ok' })
  store.addNotice('a notice')
  store.addConflict({ id: 'c1', pageId: PAGE, boxId: 'b1', device: 'Device 1', mine: 'm', theirs: 't', merged: 'g', at: 1 })
  store.setSyncMeta('pushed:' + PAGE, new Uint8Array([1, 2, 3, 255]))
  store.setSyncMeta('deltaCursor', new TextEncoder().encode('cursor-7'))
  store.markSyncSeen('item-1', 'etag-1')
  store.markBlobSynced('ab'.repeat(32) + '.png')
  store.setImportItem('onenote-1', { lastModified: '2026-01-01', status: 'done' })
  store.setSetting('theme', 'dark')
  store.recordTransport({ remote: 'https:example.com', transport: 'tls', kex: 'X25519MLKEM768', pq: 'hybrid', source: 'probe', at: 2 })
  store.close()
  const db = openDatabase(file, key)
  db.prepare('INSERT INTO import_map (onenote_id, slate_id) VALUES (?, ?)').run('onenote-1', PAGE)
  if (key) {
    db.exec(BLOB_DATA_TABLE)
    db.prepare('INSERT INTO blob_data (name, mime, data) VALUES (?, ?, ?)').run('cd'.repeat(32) + '.png', 'image/png', Buffer.from([9, 8, 7]))
  }
  // The newest update deleted: its id stays taken (sqlite_sequence), a reader's cursor may be past it.
  db.prepare('DELETE FROM updates WHERE id = (SELECT max(id) FROM updates)').run()
  db.close()
}

describe('compaction keeps a 0.8.2-schema database exactly', () => {
  for (const { kind, name, key: makeKey } of KINDS) {
    it(`${kind}: every row of every table, the schema and the AUTOINCREMENT marks are identical after the rewrite`, () => {
      const file = join(dir, name)
      const key = makeKey()
      filled(file, key)
      const before = dump(file, key)
      expect(before['user_version']).toEqual([3])
      expect(Object.keys(before).sort()).toEqual(
        [
          'audit', 'blob_synced', 'conflicts', 'doc_heads', 'import_items', 'import_map', 'notices', 'search', 'seq_counter', 'settings', 'snapshots',
          'sqlite_master', 'sqlite_sequence', 'sync_meta', 'sync_seen', 'transport_observations', 'updates', 'user_version', ...(key ? ['blob_data'] : []),
        ].sort(),
      )
      compactDatabase({ file, key })
      expect(dump(file, key)).toEqual(before)
    })
  }
})

function noBlobs(): BlobStore {
  return {
    put: () => {
      throw new Error('no images here')
    },
    list: () => [],
    has: () => false,
    read: (n) => {
      throw new Error(`no blob ${n}`)
    },
    write: () => undefined,
    readForUrl: () => null,
    remove: () => undefined,
    sweep: () => 0,
  }
}

/** Edits the page as a session would: the new ops stored as one local update. */
function edit(store: DocStore, fn: (page: PageDoc) => void): void {
  const doc = new LoroDoc()
  try {
    importParts(doc, store.load(PAGE))
    withHandles((h) => {
      const before = h.own(doc.oplogVersion())
      fn(new PageDoc(doc))
      doc.commit()
      store.append(PAGE, doc.export({ mode: 'update', from: before }))
    })
  } finally {
    doc.free()
  }
}

function pageText(store: DocStore): string[] {
  const doc = new LoroDoc()
  try {
    importParts(doc, store.load(PAGE))
    const page = new PageDoc(doc)
    return page
      .listBoxes()
      .map((b) => boxText(page, b.id) ?? '')
      .sort()
  } finally {
    doc.free()
  }
}

describe('compaction between two syncs', () => {
  for (const { kind, name, key: makeKey } of KINDS) {
    it(`${kind}: the rewritten device pushes and pulls nothing again, then syncs on as before`, async () => {
      const drive = memoryDrive()
      const key = makeKey()
      const fileA = join(dir, name)
      const fileB = join(dir, 'b.db')
      let a = new DocStore(fileA, { key, compact: false })
      const b = new DocStore(fileB, { compact: false })
      const engine = (store: DocStore, id: string) => new SyncEngine({ local: docStoreLocal(store, noBlobs(), () => undefined), remote: drive, deviceId: id, deviceName: id, compactAfter: 50 })
      try {
        let box = ''
        edit(a, (p) => {
          box = addTextBox(p, 'from A')
        })
        expect((await engine(a, 'device-a').syncOnce()).pushed).toBe(1)
        expect((await engine(b, 'device-b').syncOnce()).pulled).toBe(1)

        a.close()
        compactDatabase({ file: fileA, key })
        a = new DocStore(fileA, { key, compact: false })
        const again = await engine(a, 'device-a').syncOnce()
        expect([again.status, again.pushed, again.pulled]).toEqual(['idle-synced', 0, 0])

        edit(b, (p) => appendText(p, box, ' and B'))
        expect((await engine(b, 'device-b').syncOnce()).pushed).toBe(1)
        const pulled = await engine(a, 'device-a').syncOnce()
        expect([pulled.pushed, pulled.pulled]).toEqual([0, 1])
        edit(a, (p) => addTextBox(p, 'A after the rewrite'))
        expect((await engine(a, 'device-a').syncOnce()).pushed).toBe(1)
        expect((await engine(b, 'device-b').syncOnce()).pulled).toBe(1)
        expect(pageText(a)).toEqual(['A after the rewrite', 'from A and B'])
        expect(pageText(b)).toEqual(pageText(a))
      } finally {
        a.close()
        b.close()
      }
    })
  }
})

/**
 * Another program with the plaintext notes open the way the slate-mcp CLI holds them (`new DocStore(slate.db)` for
 * its whole life): a WAL connection that has read, then sits idle with no transaction. Electron's own Node, through
 * node:sqlite, so the lock is another process's.
 */
async function idleReader(file: string): Promise<ChildProcess> {
  const script = [
    "const { DatabaseSync } = require('node:sqlite')",
    'const db = new DatabaseSync(process.argv[1])',
    "process.stdout.write('rows ' + db.prepare('SELECT count(*) AS n FROM updates').get().n + '\\n')",
    "process.stdin.on('data', () => process.stdout.write('rows ' + db.prepare('SELECT count(*) AS n FROM updates').get().n + '\\n'))",
  ].join(';')
  const child = spawn(process.execPath, ['-e', script, file], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, stdio: ['pipe', 'pipe', 'inherit'] })
  await nextLine(child)
  return child
}

function nextLine(child: ChildProcess): Promise<string> {
  return new Promise((resolve, reject) => {
    child.stdout!.once('data', (b: Buffer) => resolve(b.toString().trim()))
    child.once('exit', (code) => reject(new Error(`the reader exited (${String(code)})`)))
  })
}

describe('compaction while another process holds the plaintext notes', () => {
  it('refuses while an idle connection in another process (slate-mcp) has them open, and changes nothing', async () => {
    const file = join(dir, 'slate.db')
    filled(file, null)
    const before = readFileSync(file)
    const reader = await idleReader(file)
    try {
      expect(() => compactDatabase({ file, key: null })).toThrow(OtherProgramHasNotesOpen)
      expect(readFileSync(file).equals(before)).toBe(true)
      expect(readdirSync(dir).filter((n) => n.includes('.compact.'))).toEqual([])
      // The other program still reads the same, live file.
      reader.stdin!.write('\n')
      expect(await nextLine(reader)).toBe('rows 5')
    } finally {
      reader.kill()
    }
  })
})
