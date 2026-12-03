import { env } from '../testHooks'
import { closeSync, constants, copyFileSync, existsSync, fstatSync, fsyncSync, linkSync, lstatSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statfsSync, statSync, writeSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { LoroDoc } from 'loro-crdt'
import { BLOB_DATA_TABLE } from '../blobs'
import { DocStore } from '../store'
import { readJsonCappedSync } from '../vault/atomic'
import { toHex, vaultNative } from '../vault/native'
import type { KeyHandle } from '@slate/native'
import { openDatabase, type Database } from './openDatabase'

/** §7.4 steps 2–4; a crash can be injected before each (`SLATE_TEST_CRASH_AT=<step>`). */
export const MIGRATION_STEPS = ['checkpoint', 'copy', 'blobs', 'rekey', 'verify', 'wal', 'rename'] as const
export type MigrationStep = (typeof MIGRATION_STEPS)[number]

export class OtherProgramHasNotesOpen extends Error {
  constructor() {
    super("Another program has your notes open (for example an AI agent's slate-mcp). Close it and try again.")
    this.name = 'OtherProgramHasNotesOpen'
  }
}

export class MigrationVerifyFailed extends Error {
  constructor(detail: string) {
    super(`The encrypted copy did not match your notes: ${detail}`)
    this.name = 'MigrationVerifyFailed'
  }
}

const BLOB_NAME = /^([a-f0-9]{64})\.[a-z0-9]{1,5}$/
const DOC_ID = /^(notebook|page):[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

function crashPoint(step: MigrationStep): void {
  const testing = env('SLATE_E2E') === '1' || env('VITEST') !== undefined
  if (testing && env('SLATE_TEST_CRASH_AT') === step) throw new Error(`Injected crash before ${step}`)
}

function isBusy(err: unknown): boolean {
  const code = (err as { code?: string }).code ?? ''
  return code.startsWith('SQLITE_BUSY') || code.startsWith('SQLITE_LOCKED')
}

/** Makes this connection the only one that can use the database until it is closed (§15 N3); `key` for an encrypted one. */
export function holdExclusive(file: string, key: KeyHandle | null = null): Database.Database {
  let db: Database.Database
  try {
    db = openDatabase(file, key)
  } catch (err) {
    if (isBusy(err)) throw new OtherProgramHasNotesOpen()
    throw err
  }
  try {
    db.pragma('busy_timeout = 0')
    db.pragma('locking_mode = EXCLUSIVE')
    db.exec('BEGIN IMMEDIATE')
    db.exec('COMMIT')
    return db
  } catch (err) {
    db.close()
    if (isBusy(err)) throw new OtherProgramHasNotesOpen()
    throw err
  }
}

function userTables(db: Database.Database): string[] {
  return (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{ name: string }>).map(
    (r) => r.name,
  )
}

function rowCount(db: Database.Database, table: string): number {
  return (db.prepare(`SELECT count(*) AS n FROM "${table.replace(/"/g, '""')}"`).get() as { n: number }).n
}

/**
 * Zeroes a file in place before unlinking it (review N2): the temp copy holds the notes and images in
 * plaintext, and an unlinked file's blocks would otherwise keep them until reused. Best effort: an SSD
 * or a copy-on-write file system may still keep old blocks; cleanupPlaintext treats slate.db the same.
 * Only the file itself: a symlink planted at a temp name is never followed (O_NOFOLLOW), and anything
 * but a regular file is left alone, so the scrub can never zero some other file.
 */
function scrub(file: string): void {
  let fd: number
  try {
    fd = openSync(file, constants.O_RDWR | constants.O_NOFOLLOW)
  } catch {
    return
  }
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile()) return
    const size = stat.size
    const zeros = Buffer.alloc(Math.min(size, 1 << 20))
    for (let at = 0; at < size; at += zeros.length) writeSync(fd, zeros, 0, Math.min(zeros.length, size - at), at)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

function removeTemp(tmp: string): void {
  for (const f of [tmp, `${tmp}-journal`, `${tmp}-wal`, `${tmp}-shm`]) {
    scrub(f)
    rmSync(f, { force: true })
  }
}

/**
 * SQLCipher cannot encrypt a plaintext file in place (rekey on an unkeyed database is SQLITE_MISUSE),
 * so the plaintext copy is exported into a new file keyed from the handle. The module does the ATTACH
 * and sqlcipher_export itself (importPlaintextDatabase); SQL text may do neither (review M1).
 */
function exportEncrypted(plainFile: string, encFile: string, key: KeyHandle): void {
  const out = openDatabase(encFile, key, { wal: false })
  try {
    out.importPlaintextDatabase(plainFile)
  } finally {
    out.close()
  }
}

function fsyncPath(path: string): void {
  const fd = openSync(path, 'r')
  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

/** Inserts every image whose bytes hash to its name; returns the names left out. */
function insertImages(db: Database.Database, blobsDir: string): { images: number; skipped: string[] } {
  db.exec(BLOB_DATA_TABLE)
  const insert = db.prepare('INSERT OR REPLACE INTO blob_data (name, mime, data) VALUES (?, ?, ?)')
  const mimes: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp' }
  const skipped: string[] = []
  let images = 0
  let names: string[] = []
  try {
    names = readdirSync(blobsDir).filter((n) => BLOB_NAME.test(n)).sort()
  } catch {
    // No images folder: nothing to move.
  }
  db.transaction(() => {
    for (const name of names) {
      let data: Buffer
      try {
        data = readFileSync(join(blobsDir, name))
      } catch {
        skipped.push(name)
        continue
      }
      if (toHex(vaultNative().sha256(data)) !== BLOB_NAME.exec(name)![1]) {
        skipped.push(name)
        continue
      }
      insert.run(name, mimes[name.slice(name.lastIndexOf('.') + 1)] ?? 'application/octet-stream', data)
      images++
    }
  })()
  return { images, skipped }
}

function verify(copy: Database.Database, plain: Database.Database, images: number): void {
  const integrity = copy.pragma('integrity_check', { simple: true })
  if (integrity !== 'ok') throw new MigrationVerifyFailed(`integrity check: ${String(integrity)}`)
  for (const table of userTables(plain)) {
    const [want, got] = [rowCount(plain, table), rowCount(copy, table)]
    if (want !== got) throw new MigrationVerifyFailed(`${table} has ${got} rows, expected ${want}`)
  }
  const docIds = (copy.prepare('SELECT doc_id FROM snapshots UNION SELECT doc_id FROM updates').all() as Array<{ doc_id: string }>).map((r) => r.doc_id)
  const snapshot = copy.prepare('SELECT data FROM snapshots WHERE doc_id = ?')
  const updates = copy.prepare('SELECT data FROM updates WHERE doc_id = ? ORDER BY id')
  for (const docId of docIds) {
    const doc = new LoroDoc()
    const parts = [...(snapshot.all(docId) as Array<{ data: Buffer }>), ...(updates.all(docId) as Array<{ data: Buffer }>)]
    try {
      for (const part of parts) doc.import(new Uint8Array(part.data))
    } catch (err) {
      throw new MigrationVerifyFailed(`${docId} does not load (${err instanceof Error ? err.message : String(err)})`)
    }
  }
  const stored = rowCount(copy, 'blob_data')
  if (stored !== images) throw new MigrationVerifyFailed(`${stored} images stored, expected ${images}`)
}

export interface CopyAndEncryptOptions {
  plainFile: string
  outFile: string
  /** The module key handle for the encrypted copy; the caller owns (and destroys) it. */
  key: KeyHandle
  blobsDir: string
  /** The caller's `holdExclusive` connection; without one, this holds the file itself for the copy. */
  held?: Database.Database
  /** Test seam: runs after each step with the temp copy's path. */
  afterStep?: (step: MigrationStep, tmp: string) => void
}

/**
 * Writes an encrypted copy of the plaintext database (with the images inside) to `outFile`.
 * Re-runnable: a previous attempt's temp copy is discarded. The plaintext database is only read.
 */
export function copyAndEncrypt(opts: CopyAndEncryptOptions): { images: number; skipped: string[] } {
  const { plainFile, outFile, key, blobsDir } = opts
  const tmp = `${outFile}.tmp`
  const enc = `${outFile}.enc.tmp`
  if (existsSync(outFile)) throw new Error(`${basename(outFile)} already exists; Slate will not overwrite an encrypted database`)
  const held = opts.held ?? holdExclusive(plainFile)
  const step = (name: MigrationStep, run: () => void): void => {
    crashPoint(name)
    run()
    opts.afterStep?.(name, tmp)
  }
  let copy: Database.Database | undefined
  try {
    removeTemp(tmp)
    removeTemp(enc)
    let report = { images: 0, skipped: [] as string[] }
    step('checkpoint', () => held.pragma('wal_checkpoint(TRUNCATE)'))
    step('copy', () => copyFileSync(plainFile, tmp))
    step('blobs', () => {
      copy = openDatabase(tmp, null, { wal: false })
      // A rollback journal: the export attaches this file, and nothing may wait in a -wal beside it.
      copy.pragma('journal_mode = DELETE')
      report = insertImages(copy, blobsDir)
    })
    step('rekey', () => {
      copy!.close()
      copy = undefined
      exportEncrypted(tmp, enc, key)
      removeTemp(tmp)
      renameSync(enc, tmp)
    })
    step('verify', () => {
      copy = openDatabase(tmp, key, { wal: false })
      verify(copy, held, report.images)
    })
    step('wal', () => {
      copy!.pragma('journal_mode = WAL')
      copy!.close()
      copy = undefined
    })
    step('rename', () => {
      fsyncPath(tmp)
      renameSync(tmp, outFile)
      fsyncPath(dirname(outFile))
    })
    return report
  } catch (err) {
    copy?.close()
    removeTemp(tmp)
    removeTemp(enc)
    throw err
  } finally {
    if (!opts.held) held.close()
  }
}

/**
 * An encrypted database re-encrypted under a new key, as a new file (§7.5 rejoin since C5): a database key
 * never moves to another KEK (review C4 M1-R), so a device joining another vault gets a fresh LK and its notes
 * are copied and rekeyed. `fromFile` is only read; `outFile` appears only once its copy is complete and opens
 * under `toKey`. The caller owns both handles; nothing else may have `fromFile` open.
 */
export function copyAndRekey(opts: { fromFile: string; fromKey: KeyHandle; outFile: string; toKey: KeyHandle }): void {
  const { fromFile, fromKey, outFile, toKey } = opts
  const tmp = `${outFile}.tmp`
  if (existsSync(outFile)) throw new Error(`${basename(outFile)} already exists; Slate will not overwrite an encrypted database`)
  let db: Database.Database | undefined
  try {
    removeTemp(tmp)
    db = openDatabase(fromFile, fromKey, { wal: false })
    db.pragma('wal_checkpoint(TRUNCATE)')
    const want = rowCounts(db)
    db.close()
    db = undefined
    copyFileSync(fromFile, tmp)
    db = openDatabase(tmp, fromKey, { wal: false })
    // A rollback journal: the rekey rewrites every page, and nothing may wait in a -wal beside the copy.
    db.pragma('journal_mode = DELETE')
    db.rekeyWithHandle(toKey)
    db.close()
    db = undefined
    db = openDatabase(tmp, toKey, { wal: false })
    // Review C9 C1: the copy counts only once it opens under the new key with every row of the original.
    if (db.pragma('integrity_check', { simple: true }) !== 'ok') throw new Error('The re-encrypted copy of your notes failed its integrity check; nothing was changed')
    const got = rowCounts(db)
    if (got.updates !== want.updates || got.snapshots !== want.snapshots) throw new Error('The re-encrypted copy of your notes is incomplete; nothing was changed')
    db.pragma('journal_mode = WAL')
    db.close()
    db = undefined
    fsyncPath(tmp)
    renameSync(tmp, outFile)
    fsyncPath(dirname(outFile))
  } catch (err) {
    db?.close()
    removeTemp(tmp)
    throw err
  }
}

/** Compaction's steps; `afterStep` runs after each (the crash tests snapshot the folder there). */
export const COMPACT_STEPS = ['hold', 'copy', 'verify', 'detach', 'link', 'swap', 'scrub'] as const
export type CompactStep = (typeof COMPACT_STEPS)[number]

export class NotEnoughSpace extends Error {
  constructor(need: number, free: number) {
    super(`Compacting the notes needs ${Math.ceil(need / 1024 / 1024)} MB free on the disk, and ${Math.floor(free / 1024 / 1024)} MB is free. Free some space and try again.`)
    this.name = 'NotEnoughSpace'
  }
}

export class UnknownTable extends Error {
  constructor(what: string) {
    super(`Your notes database holds ${what}, which this version of Slate does not know how to copy; nothing was changed.`)
    this.name = 'UnknownTable'
  }
}

export class CompactVerifyFailed extends Error {
  constructor(detail: string) {
    super(`The compacted copy did not match your notes, so it was not used: ${detail}`)
    this.name = 'CompactVerifyFailed'
  }
}

/** The copy is written beside the database, so the disk needs the database's size again plus headroom. */
export function compactionSpaceNeeded(bytes: number): number {
  return bytes + Math.max(Math.ceil(bytes / 10), 16 * 1024 * 1024)
}

/**
 * One table's copy, every statement a literal (SQL text is never built: the guardrail), so a table nobody listed
 * here is refused (`UnknownTable`) instead of dropped. The schema of the copy comes from DocStore's own migrations.
 */
interface TableCopy {
  table: string
  columns: readonly string[]
  count: (db: Database.Database) => number
  rows: (db: Database.Database) => IterableIterator<unknown[]>
  insert: (db: Database.Database) => Database.Statement
}

const TABLES: readonly TableCopy[] = [
  {
    table: 'snapshots',
    columns: ['doc_id', 'data'],
    count: (db) => (db.prepare('SELECT count(*) AS n FROM snapshots').get() as { n: number }).n,
    rows: (db) => db.prepare('SELECT doc_id, data FROM snapshots').raw(true).iterate() as IterableIterator<unknown[]>,
    insert: (db) => db.prepare('INSERT INTO snapshots (doc_id, data) VALUES (?, ?)'),
  },
  {
    table: 'updates',
    columns: ['id', 'doc_id', 'data', 'origin'],
    count: (db) => (db.prepare('SELECT count(*) AS n FROM updates').get() as { n: number }).n,
    rows: (db) => db.prepare('SELECT id, doc_id, data, origin FROM updates ORDER BY id').raw(true).iterate() as IterableIterator<unknown[]>,
    insert: (db) => db.prepare('INSERT INTO updates (id, doc_id, data, origin) VALUES (?, ?, ?, ?)'),
  },
  {
    table: 'settings',
    columns: ['key', 'value'],
    count: (db) => (db.prepare('SELECT count(*) AS n FROM settings').get() as { n: number }).n,
    rows: (db) => db.prepare('SELECT key, value FROM settings').raw(true).iterate() as IterableIterator<unknown[]>,
    insert: (db) => db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)'),
  },
  {
    table: 'audit',
    columns: ['id', 'ts', 'tool', 'target', 'outcome'],
    count: (db) => (db.prepare('SELECT count(*) AS n FROM audit').get() as { n: number }).n,
    rows: (db) => db.prepare('SELECT id, ts, tool, target, outcome FROM audit ORDER BY id').raw(true).iterate() as IterableIterator<unknown[]>,
    insert: (db) => db.prepare('INSERT INTO audit (id, ts, tool, target, outcome) VALUES (?, ?, ?, ?, ?)'),
  },
  {
    table: 'import_items',
    columns: ['id', 'last_modified', 'status', 'error'],
    count: (db) => (db.prepare('SELECT count(*) AS n FROM import_items').get() as { n: number }).n,
    rows: (db) => db.prepare('SELECT id, last_modified, status, error FROM import_items').raw(true).iterate() as IterableIterator<unknown[]>,
    insert: (db) => db.prepare('INSERT INTO import_items (id, last_modified, status, error) VALUES (?, ?, ?, ?)'),
  },
  {
    table: 'import_map',
    columns: ['onenote_id', 'slate_id'],
    count: (db) => (db.prepare('SELECT count(*) AS n FROM import_map').get() as { n: number }).n,
    rows: (db) => db.prepare('SELECT onenote_id, slate_id FROM import_map').raw(true).iterate() as IterableIterator<unknown[]>,
    insert: (db) => db.prepare('INSERT INTO import_map (onenote_id, slate_id) VALUES (?, ?)'),
  },
  {
    table: 'sync_meta',
    columns: ['key', 'value'],
    count: (db) => (db.prepare('SELECT count(*) AS n FROM sync_meta').get() as { n: number }).n,
    rows: (db) => db.prepare('SELECT key, value FROM sync_meta').raw(true).iterate() as IterableIterator<unknown[]>,
    insert: (db) => db.prepare('INSERT INTO sync_meta (key, value) VALUES (?, ?)'),
  },
  {
    table: 'sync_seen',
    columns: ['item_id', 'etag'],
    count: (db) => (db.prepare('SELECT count(*) AS n FROM sync_seen').get() as { n: number }).n,
    rows: (db) => db.prepare('SELECT item_id, etag FROM sync_seen').raw(true).iterate() as IterableIterator<unknown[]>,
    insert: (db) => db.prepare('INSERT INTO sync_seen (item_id, etag) VALUES (?, ?)'),
  },
  {
    table: 'blob_synced',
    columns: ['name'],
    count: (db) => (db.prepare('SELECT count(*) AS n FROM blob_synced').get() as { n: number }).n,
    rows: (db) => db.prepare('SELECT name FROM blob_synced').raw(true).iterate() as IterableIterator<unknown[]>,
    insert: (db) => db.prepare('INSERT INTO blob_synced (name) VALUES (?)'),
  },
  {
    table: 'conflicts',
    columns: ['id', 'page_id', 'box_id', 'device', 'mine', 'theirs', 'merged', 'at'],
    count: (db) => (db.prepare('SELECT count(*) AS n FROM conflicts').get() as { n: number }).n,
    rows: (db) => db.prepare('SELECT id, page_id, box_id, device, mine, theirs, merged, at FROM conflicts').raw(true).iterate() as IterableIterator<unknown[]>,
    insert: (db) => db.prepare('INSERT INTO conflicts (id, page_id, box_id, device, mine, theirs, merged, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'),
  },
  {
    table: 'notices',
    columns: ['id', 'ts', 'message'],
    count: (db) => (db.prepare('SELECT count(*) AS n FROM notices').get() as { n: number }).n,
    rows: (db) => db.prepare('SELECT id, ts, message FROM notices ORDER BY id').raw(true).iterate() as IterableIterator<unknown[]>,
    insert: (db) => db.prepare('INSERT INTO notices (id, ts, message) VALUES (?, ?, ?)'),
  },
  {
    table: 'transport_observations',
    columns: ['remote', 'transport', 'kex', 'pq', 'source', 'at'],
    count: (db) => (db.prepare('SELECT count(*) AS n FROM transport_observations').get() as { n: number }).n,
    rows: (db) => db.prepare('SELECT remote, transport, kex, pq, source, at FROM transport_observations').raw(true).iterate() as IterableIterator<unknown[]>,
    insert: (db) => db.prepare('INSERT INTO transport_observations (remote, transport, kex, pq, source, at) VALUES (?, ?, ?, ?, ?, ?)'),
  },
  {
    // Inserted row by row into a fresh FTS5 table, the index is rebuilt: none of the old segments' deleted entries come along.
    table: 'search',
    columns: ['page_id', 'section_id', 'notebook_id', 'box_id', 'ord', 'text'],
    count: (db) => (db.prepare('SELECT count(*) AS n FROM search').get() as { n: number }).n,
    rows: (db) => db.prepare('SELECT rowid, page_id, section_id, notebook_id, box_id, ord, text FROM search ORDER BY rowid').raw(true).iterate() as IterableIterator<unknown[]>,
    insert: (db) => db.prepare('INSERT INTO search (rowid, page_id, section_id, notebook_id, box_id, ord, text) VALUES (?, ?, ?, ?, ?, ?, ?)'),
  },
  {
    table: 'doc_heads',
    columns: ['doc_id', 'local_seq'],
    count: (db) => (db.prepare('SELECT count(*) AS n FROM doc_heads').get() as { n: number }).n,
    rows: (db) => db.prepare('SELECT doc_id, local_seq FROM doc_heads').raw(true).iterate() as IterableIterator<unknown[]>,
    insert: (db) => db.prepare('INSERT INTO doc_heads (doc_id, local_seq) VALUES (?, ?)'),
  },
  {
    table: 'seq_counter',
    columns: ['id', 'seq'],
    count: (db) => (db.prepare('SELECT count(*) AS n FROM seq_counter').get() as { n: number }).n,
    rows: (db) => db.prepare('SELECT id, seq FROM seq_counter').raw(true).iterate() as IterableIterator<unknown[]>,
    // Migration 3 seeds this table's one row in the empty copy: the original's replaces it.
    insert: (db) => db.prepare('INSERT OR REPLACE INTO seq_counter (id, seq) VALUES (?, ?)'),
  },
  {
    table: 'blob_data',
    columns: ['name', 'mime', 'data'],
    count: (db) => (db.prepare('SELECT count(*) AS n FROM blob_data').get() as { n: number }).n,
    rows: (db) => db.prepare('SELECT name, mime, data FROM blob_data').raw(true).iterate() as IterableIterator<unknown[]>,
    insert: (db) => db.prepare('INSERT INTO blob_data (name, mime, data) VALUES (?, ?, ?)'),
  },
]

/** The FTS5 `search` table's own storage: made with the virtual table and filled by its inserts, never copied. */
const SEARCH_SHADOWS = new Set(['search_data', 'search_idx', 'search_content', 'search_docsize', 'search_config'])

function tableNames(db: Database.Database): string[] {
  return (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY name").all() as Array<{ name: string }>).map((r) => r.name)
}

function columnNames(db: Database.Database, table: string): string[] {
  return (db.prepare('SELECT name FROM pragma_table_info(?) ORDER BY cid').all(table) as Array<{ name: string }>).map((r) => r.name).sort()
}

/** The tables `db` holds that TABLES copies; throws on any table, or column, it would leave behind. */
function copiesFor(db: Database.Database): TableCopy[] {
  const known = new Map(TABLES.map((t) => [t.table, t]))
  const out: TableCopy[] = []
  for (const name of tableNames(db)) {
    if (SEARCH_SHADOWS.has(name)) continue
    const copy = known.get(name)
    if (!copy) throw new UnknownTable(`a table named ${JSON.stringify(name)}`)
    const missing = columnNames(db, name).filter((c) => !copy.columns.includes(c))
    if (missing.length > 0) throw new UnknownTable(`columns ${missing.join(', ')} in ${name}`)
    out.push(copy)
  }
  return out
}

function sequences(db: Database.Database): Array<{ name: string; seq: number }> {
  const has = db.prepare("SELECT 1 AS hit FROM sqlite_master WHERE type = 'table' AND name = 'sqlite_sequence'").get() !== undefined
  return has ? (db.prepare('SELECT name, seq FROM sqlite_sequence ORDER BY name').all() as Array<{ name: string; seq: number }>) : []
}

/** Every row of `from` into the empty, migrated `to`, in one transaction, AUTOINCREMENT marks included. */
function copyRows(from: Database.Database, to: Database.Database, copies: readonly TableCopy[]): void {
  to.transaction(() => {
    for (const copy of copies) {
      const insert = copy.insert(to)
      for (const row of copy.rows(from)) insert.run(...row)
    }
    // Rows deleted at the top of an AUTOINCREMENT table leave its mark above max(id); a reader's cursor may be past them.
    for (const { name, seq } of sequences(from)) {
      if (to.prepare('UPDATE sqlite_sequence SET seq = ? WHERE name = ?').run(seq, name).changes === 0) to.prepare('INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)').run(name, seq)
    }
  })()
}

function verifyCompacted(copy: Database.Database, held: Database.Database, copies: readonly TableCopy[]): void {
  const integrity = copy.pragma('integrity_check', { simple: true })
  if (integrity !== 'ok') throw new CompactVerifyFailed(`integrity check: ${String(integrity)}`)
  const [want, got] = [tableNames(held).join(','), tableNames(copy).join(',')]
  if (want !== got) throw new CompactVerifyFailed(`tables ${got}, expected ${want}`)
  if (copy.pragma('user_version', { simple: true }) !== held.pragma('user_version', { simple: true })) throw new CompactVerifyFailed('schema version differs')
  for (const table of copies) {
    const [n, m] = [table.count(held), table.count(copy)]
    if (n !== m) throw new CompactVerifyFailed(`${table.table} has ${m} rows, expected ${n}`)
  }
  if (JSON.stringify(sequences(copy)) !== JSON.stringify(sequences(held))) throw new CompactVerifyFailed('AUTOINCREMENT marks differ')
}

/** The two names compaction writes beside the database: the fresh copy, and a second link to the file it replaces. */
function compactNames(outFile: string): { tmp: string; old: string } {
  return { tmp: `${outFile}.compact.tmp`, old: `${outFile}.compact.old` }
}

function sizeOf(path: string): number {
  try {
    return statSync(path).size
  } catch {
    return 0
  }
}

/**
 * `${file}.compact.old` once compaction is over: zeroed and unlinked when it is the replaced database, only unlinked
 * when it is still the live file under a second name (a stop before the swap), and put back if the live name is gone.
 */
function dropOldCopy(file: string): void {
  const { old } = compactNames(file)
  let o: ReturnType<typeof lstatSync>
  try {
    o = lstatSync(old)
  } catch {
    return
  }
  if (!o.isFile() && !o.isSymbolicLink()) return
  if (o.isFile() && !existsSync(file)) {
    renameSync(old, file)
    return
  }
  if (o.isFile()) {
    const live = statSync(file)
    if (live.ino !== o.ino || live.dev !== o.dev) scrub(old)
  }
  rmSync(old, { force: true })
}

/**
 * What a compaction cut short leaves beside `file`, cleared: the fresh copy (scrubbed: for a plaintext database it
 * holds the notes) and the old link (`dropOldCopy`). The live name always holds a complete database, old or new.
 */
export function recoverCompaction(file: string): void {
  removeTemp(compactNames(file).tmp)
  dropOldCopy(file)
}

export interface CompactOptions {
  file: string
  /** The database key handle for an encrypted database (the caller owns it), null for the plaintext one. */
  key: KeyHandle | null
  /** For tests: the free bytes on the disk holding `dir`. */
  freeBytes?: (dir: string) => number
  /** Test seam: runs after each step. */
  afterStep?: (step: CompactStep) => void
}

function diskFree(dir: string): number {
  const s = statfsSync(dir)
  return s.bavail * s.bsize
}

/** Refuses with NotEnoughSpace when the disk holding `file` cannot take the copy. */
export function checkCompactionSpace(file: string, freeBytes: (dir: string) => number = diskFree): void {
  const need = compactionSpaceNeeded(sizeOf(file) + sizeOf(`${file}-wal`))
  const free = freeBytes(dirname(file))
  if (free < need) throw new NotEnoughSpace(need, free)
}

/**
 * Rewrites the database as a fresh file without its free pages (GDPR-04): what VACUUM would do, which the module's
 * authorizer refuses (it attaches). Every row is read through a held, exclusive connection and inserted, by literal
 * statements, into a new file that DocStore's migrations gave the same schema, keyed with the same handle when
 * encrypted, so the copy is ciphertext from its first page and opens with nothing but the original's key. No SQL
 * attaches or exports anything, so the authorizer is not asked to allow more than it does. The copy is verified, then swapped
 * in by one rename, after a second link to the old file is made so it can be zeroed once replaced. Nothing else may
 * have the notes open (the caller closes the app's own connections). Returns the sizes before and after, in bytes.
 */
export function compactDatabase(opts: CompactOptions): { before: number; after: number } {
  const { file, key } = opts
  const { tmp, old } = compactNames(file)
  const dir = dirname(file)
  recoverCompaction(file)
  checkCompactionSpace(file, opts.freeBytes)
  const step = (name: CompactStep, run: () => void): void => {
    run()
    opts.afterStep?.(name)
  }
  let held: Database.Database | undefined
  let copy: Database.Database | undefined
  let before = 0
  let copies: TableCopy[] = []
  try {
    step('hold', () => {
      held = holdExclusive(file, key)
      held.pragma('wal_checkpoint(TRUNCATE)')
      before = sizeOf(file) + sizeOf(`${file}-wal`)
      copies = copiesFor(held)
    })
    step('copy', () => {
      copy = openDatabase(tmp, key, { wal: false })
      // The same migrations the app runs build the schema and set user_version; no DDL text is copied.
      new DocStore(copy, { compact: false })
      if (copies.some((c) => c.table === 'blob_data')) copy.exec(BLOB_DATA_TABLE)
      copyRows(held!, copy, copies)
      copy.prepare(`INSERT INTO search (search) VALUES ('optimize')`).run()
    })
    step('verify', () => {
      verifyCompacted(copy!, held!, copies)
      copy!.close()
      copy = undefined
    })
    step('detach', () => {
      // Out of WAL while it is still held, so the old file leaves no -wal or -shm under the name the copy takes.
      held!.pragma('journal_mode = DELETE')
      for (const f of [`${file}-wal`, `${file}-shm`]) {
        scrub(f)
        rmSync(f, { force: true })
      }
    })
    step('link', () => {
      linkSync(file, old)
      fsyncPath(dir)
    })
    step('swap', () => {
      fsyncPath(tmp)
      renameSync(tmp, file)
      fsyncPath(dir)
    })
    step('scrub', () => {
      held!.close()
      held = undefined
      dropOldCopy(file)
    })
    return { before, after: sizeOf(file) }
  } catch (err) {
    copy?.close()
    held?.close()
    recoverCompaction(file)
    throw err
  }
}

/** The note rows a copy must carry over (the snapshots and the updates of every doc). */
function rowCounts(db: Database.Database): { updates: number; snapshots: number } {
  const updates = (db.prepare('SELECT count(*) AS n FROM updates').get() as { n: number }).n
  const snapshots = (db.prepare('SELECT count(*) AS n FROM snapshots').get() as { n: number }).n
  return { updates, snapshots }
}

/** Doc ids that are not `notebook:<uuidv4>` / `page:<uuidv4>`; encrypted remote names need that shape (§15 N1). */
export function verifyDocIds(db: Database.Database): string[] {
  const rows = db.prepare('SELECT doc_id FROM snapshots UNION SELECT doc_id FROM updates').all() as Array<{ doc_id: string }>
  return rows.map((r) => r.doc_id).filter((id) => !DOC_ID.test(id))
}

/**
 * The database `local-keys.json` names (its `db` field is not secret); undefined without the file,
 * null when the file is there but unreadable (oversized, not a file, not JSON): then nobody can
 * tell which database is live.
 */
/**
 * The live database as local-keys.json names it: undefined when there is none, null when unknown. A v2 file
 * authenticates its `db`, but only under MK, which a locked device does not have: its name counts only when the
 * caller passes it verified (readLocalKeys), so a repointed `db` can never mark the real database as a stray
 * (review C1, F-GEN-01). A v1 file is trusted as it is (header-v1 vaults are untouched until C9).
 */
function currentDb(dataDir: string, verified?: string): string | undefined | null {
  const file = join(dataDir, 'local-keys.json')
  if (!existsSync(file)) return undefined
  try {
    const { db, version } = readJsonCappedSync(file) as { db?: unknown; version?: unknown }
    if (typeof db !== 'string') return null
    if (version !== 2) return db
    return verified !== undefined && verified === db ? db : null
  } catch {
    return null
  }
}

/**
 * Removes every `slate-*.db*` that `local-keys.json` does not name, and every temp copy, scrubbed. A
 * copy interrupted before its rekey is plaintext; any other is unreadable here (its key was never kept).
 * With `local-keys.json` unreadable the live database is unknown, so only the temp copies go: they are
 * never the live database, and one may be a plaintext copy of the notes (C1 re-review).
 */
export function removeStrayDatabases(dataDir: string, verifiedDb?: string): number {
  const keep = currentDb(dataDir, verifiedDb)
  let files: string[]
  try {
    files = readdirSync(dataDir)
  } catch {
    return 0
  }
  // Each stray on its own (review C5): one that cannot be removed must not leave a plaintext temp copy after it.
  let failed = 0
  for (const f of files) {
    if (!/^slate-.*\.db/.test(f)) continue
    if (f.endsWith('.compact.old')) {
      // Possibly a second name for the live database itself (a compaction stopped before its swap): never zeroed then.
      try {
        dropOldCopy(join(dataDir, f).slice(0, -'.compact.old'.length))
      } catch {
        failed++
      }
      continue
    }
    const temp = f.includes('.tmp')
    // Removing "strays" without knowing the live database could delete it.
    if (!temp && (keep === null || (keep && (f === keep || f.startsWith(`${keep}-`))))) continue
    try {
      if (temp) scrub(join(dataDir, f))
      rmSync(join(dataDir, f), { force: true })
    } catch {
      failed++
    }
  }
  return failed
}

/** §7.4 step 6: unlinks every plaintext copy of the notes once the encrypted database is authoritative. */
export function cleanupPlaintext(dataDir: string, tempDir: string = tmpdir()): void {
  // A plaintext compaction's leftovers hold the notes too, and removeStrayDatabases only reads `slate-*`. Not
  // recoverCompaction: with slate.db about to go, it would put the old copy back under that name.
  const plain = compactNames(join(dataDir, 'slate.db'))
  removeTemp(plain.tmp)
  scrub(plain.old)
  rmSync(plain.old, { force: true })
  for (const f of ['slate.db', 'slate.db-wal', 'slate.db-shm']) rmSync(join(dataDir, f), { force: true })
  for (const d of ['blobs', 'Cache', 'Code Cache']) rmSync(join(dataDir, d), { recursive: true, force: true })
  removeStrayDatabases(dataDir)
  let entries: string[] = []
  try {
    entries = readdirSync(tempDir)
  } catch {
    return
  }
  // The OneNote importer's converter output (onenote/backup.ts).
  for (const e of entries) if (e.startsWith('slate-one2html-')) rmSync(join(tempDir, e), { recursive: true, force: true })
}
