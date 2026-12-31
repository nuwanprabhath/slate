import { decodeImportBlobMeta, LoroDoc, VersionVector, type Frontiers } from 'loro-crdt'
import { exportVerifiedSnapshot, importParts, isDocId, loroIsWorn, newId, noteLoroError, NotebookDoc, PageDoc, withHandles, type BoxState, type Handles, type PMJSON } from '@slate/core'
import { boxesChangedSince, boxesTouched, boxMarkdown } from './conflicts'
import { chunkPath, parseRemotePath, snapshotPath } from './paths'
import type { ConflictRecord, LocalStore, RemoteDrive, SyncReport, SyncStatus } from './types'

export interface SyncEngineOptions {
  local: LocalStore
  remote: RemoteDrive
  deviceId: string
  /**
   * The name written into this device's record on the remote, as given: the caller decides what may leave the
   * computer (GDPR-03: strict mode passes `Device <first 8 of deviceId>`, never the hostname).
   */
  deviceName: string
  platform?: string
  /** This device's chunk count per doc above which it uploads a snapshot instead. */
  compactAfter?: number
  /** Written into the device record. */
  appVersion?: string
  /** What this build can read, written into its device record (C9: `epochs` for key epochs), so others can check. */
  capabilities?: Record<string, number>
  /** Awaited once per sync before anything is written to the drive; a throw aborts the run. */
  beforeUpload?: () => Promise<void>
}

/** Larger remote files are refused without being downloaded (§5.5). */
const MAX_FILE_BYTES = 64 * 1024 * 1024
const DAY_MS = 24 * 60 * 60 * 1000

/** Thrown by `syncOnce` when its signal aborts: a quiet stop, not a sync failure. */
export class SyncAborted extends Error {
  override name = 'AbortError'
  constructor() {
    super('Sync stopped')
  }
}

export const unverifiedMessage = (n: number) => `${n} synced files could not be verified and were ignored`

/** Device records of Slate before this release read an erased page as empty (Loro 1.17's importBatch, blast radius R1b). */
const ERASED_NEEDS = [0, 8, 0] as const
export const erasedWaitsMessage = (devices: readonly string[]) =>
  `A page whose edit history you erased waits to sync until ${devices.join(', ')} ${devices.length === 1 ? 'is' : 'are'} updated to Slate 0.8 or later; until then that device would show it empty`

/** A device record is a few hundred bytes; one larger than this is not read (a remote could serve any size). */
const MAX_DEVICE_RECORD_BYTES = 64 * 1024
const MAX_DEVICE_NAME = 64

/** A remote-chosen device name as it may appear in a notice: printable characters only, at most 64 of them. */
function shownDeviceName(name: unknown): string {
  if (typeof name !== 'string') return 'A device'
  // eslint-disable-next-line no-control-regex -- the point is to remove control characters a remote put in the name
  const printable = name.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim()
  const cut = [...printable].slice(0, MAX_DEVICE_NAME).join('')
  return cut === '' ? 'A device' : cut
}

/** Whether `version` ("0.7.14") is older than `floor`; a version Slate cannot read is not called older. */
function olderThan(version: string, floor: readonly number[]): boolean {
  const parts = /^(\d+)\.(\d+)\.(\d+)/.exec(version)?.slice(1).map(Number)
  if (!parts) return false
  for (let i = 0; i < floor.length; i++) if (parts[i] !== floor[i]) return parts[i]! < floor[i]!
  return false
}

type Counts = Pick<SyncReport, 'pushed' | 'pulled' | 'conflicts'>

/** A doc being pulled into: `doc` holds what was stored at pull start plus every import since. */
interface PullState {
  doc: LoroDoc
  /**
   * What `doc` was made from: the rows stored at pull start and each file taken in since. A file that spoils the doc
   * is undone by loading these again. Not the store's rows of that moment: they may hold an edit typed during the
   * pull, which `afterPull` would then count as pushed.
   */
  parts: Uint8Array[]
  /** The doc did not read whole before this pull's files either, so none of them is to blame for it. */
  unreadable: boolean
  /** Nothing of the doc is stored yet, and nothing has been appended this pull: a snapshot can go in as its first row. */
  empty: boolean
  /** Some stored update is waiting on one that never arrived. */
  pending: boolean
  /** Stored version at pull start. */
  before: VersionVector
  pushed: VersionVector
  /** Boxes whose content this device changed since its last completed sync. */
  localEdited: Set<string>
  /** Where the doc stood at that last sync; undefined before this device finished one. */
  base: Frontiers | undefined
  /**
   * The remote updates of this pull, kept while a conflict can arise: "theirs" is the doc at `base` plus these.
   * Data, not a fork of the doc: a fork cannot be freed by a handle scope across the pull's awaits.
   */
  remote: Uint8Array[]
  /** The version at that last sync, as stored; undefined with `base`'s meaning, but also set when it cannot be compared. */
  baseBytes: Uint8Array | undefined
  /** How far the files taken in since that sync go, those of pulls that were cut off included. */
  taken: Map<string, number>
  /** An earlier pull was cut off: `remote` does not hold every file since `base`, but `taken` covers them. */
  resumed: boolean
  /** By box. `id` is the listed conflict's, given before anything is stored, so a run that repeats this lists it once. */
  conflicts: Map<string, { id: string; mine: string; device: string }>
  /** Boxes a remote change deleted while edited here, as they were before the import; `as` is the id each is put back under. */
  restores: Map<string, { as: string; box: BoxState; content: PMJSON | null }>
}

/**
 * What a pull knows of a doc beyond the rows it stored, written before each row so that a pull cut off partway loses
 * nothing: the next one that finishes lists the conflicts and puts the boxes back.
 */
interface Unsettled {
  /** The doc's `base` when this was written, base64. Once `base` has moved, that pull finished and this is void. */
  base: string
  taken: Array<[string, number]>
  localEdited: string[]
  conflicts: Array<[string, { id: string; mine: string; device: string }]>
  restores: Array<[string, { as: string; box: BoxState; content: PMJSON | null }]>
}

export const RESTORED_MESSAGE = 'A box deleted on another device was restored because you edited it'
export const ERASED_ELSEWHERE_MESSAGE =
  'A page whose edit history was erased on another device could not be merged with the changes made here. Each device keeps its own version; on a page, the other version is listed as a conflict.'
export const ERASED_HERE_MESSAGE =
  'Changes another device made to a page whose edit history was erased here could not be merged. They are still on that device.'
export const DAMAGED_DOC_MESSAGE =
  'A page or notebook holds a change from another device that Slate cannot fully read. What is stored here is kept and everything else syncs, but conflicts on it may not be listed.'
export const ERASED_KEPT_HERE_MESSAGE =
  'A page whose edit history you erased could not be prepared for sync, so its latest changes are only on this device. Slate tries again after a restart.'

/** The version range of a shallow snapshot (an erased history, GDPR-04); null for any other file. */
function shallowRange(bytes: Uint8Array): { since: VersionVector; end: VersionVector } | null {
  try {
    const meta = decodeImportBlobMeta(bytes, false)
    if (meta.mode === 'shallow-snapshot') return { since: meta.partialStartVersionVector, end: meta.partialEndVersionVector }
    meta.partialStartVersionVector.free()
    meta.partialEndVersionVector.free()
    return null
  } catch {
    return null
  }
}

const META = {
  pushed: (docId: string) => `pushed:${docId}`,
  seq: (docId: string) => `seq:${docId}`,
  chunks: (docId: string) => `chunks:${docId}`,
  snapshot: (docId: string) => `snapshot:${docId}`,
  stale: (docId: string) => `stale:${docId}`,
  /** The doc's version when this device last finished a sync: later local edits are "mine". */
  base: (docId: string) => `base:${docId}`,
  /** The device record last written, and when. */
  device: 'deviceRecord',
  cursor: 'deltaCursor',
  /**
   * The local append sequence at the start of the last sync that finished its pull. Docs appended to since are
   * considered again by every run until one finishes: their `base` moves only then. Empty means "consider every
   * doc": set that way by `forgetPushed` and by a `selfCheck` reset, which both need a full scan next run.
   */
  changed: 'changedSeq',
  /** Erased docs waiting while a device older than 0.8 is on the remote: considered again by every run until sent. */
  held: 'heldErased',
  /** The last notice about them, so a run that changes nothing does not say it again. */
  heldNotice: 'heldErasedNotice',
  /** The docs with an `Unsettled` record, and the record of each. */
  unsettledDocs: 'unsettledDocs',
  unsettled: (docId: string) => `unsettled:${docId}`,
  /** Set once `noteDamaged` told the person about this doc. */
  damaged: (docId: string) => `damaged:${docId}`,
}

/** Lets the window route a key press between documents of a long pull. */
const yieldToEventLoop = () => new Promise<void>((resolve) => setImmediate(resolve))

const versionMap = (vv: VersionVector) => vv.toJSON() as Map<string, number>

/** The bytes of a version Loro just handed out, which is then freed. */
const encoded = (vv: VersionVector): Uint8Array => withHandles((h) => h.own(vv).encode())

/** True when `vv` holds an op `base` does not. */
function ahead(vv: VersionVector, base: VersionVector): boolean {
  for (const [peer, counter] of versionMap(vv)) if (counter > (versionMap(base).get(peer) ?? 0)) return true
  return false
}

/** How far `bytes` goes, peer by peer; nothing for bytes Loro does not recognise. */
function endOf(bytes: Uint8Array): Map<string, number> {
  try {
    return withHandles((h) => {
      const meta = decodeImportBlobMeta(bytes, false)
      h.own(meta.partialStartVersionVector)
      return versionMap(h.own(meta.partialEndVersionVector))
    })
  } catch {
    return new Map()
  }
}

/** Moves `vv` on to at least `to`. */
function advance(vv: Map<string, number>, to: Iterable<[string, number]>): Map<string, number> {
  for (const [peer, counter] of to) vv.set(peer, Math.max(counter, vv.get(peer) ?? 0))
  return vv
}

const asVersion = (vv: Map<string, number>): VersionVector => VersionVector.parseJSON(vv as Map<`${number}`, number>)

const base64 = (bytes: Uint8Array): string => {
  let text = ''
  for (const b of bytes) text += String.fromCharCode(b)
  return btoa(text)
}

const isPage = (docId: string) => docId.startsWith('page:')

/** What `bytes` is, by its header; null when Loro does not recognise it, or its checksum when that is asked for. */
function blobMode(bytes: Uint8Array, checkChecksum: boolean): string | null {
  try {
    const meta = decodeImportBlobMeta(bytes, checkChecksum)
    meta.partialStartVersionVector.free()
    meta.partialEndVersionVector.free()
    return meta.mode
  } catch {
    return null
  }
}

/** The doc these rows load as, which the caller frees. Throws when they do not load. */
function rebuilt(parts: readonly Uint8Array[]): LoroDoc {
  const doc = new LoroDoc()
  try {
    importParts(doc, parts)
    return doc
  } catch (err) {
    noteLoroError(err)
    release(doc)
    throw err
  }
}

/** Imports into `doc` (a throwaway fork) and says whether everything attached. */
function importsCleanly(doc: LoroDoc, bytes: Uint8Array): boolean {
  try {
    const status = doc.import(bytes)
    return status.pending === null || status.pending.size === 0
  } catch (err) {
    noteLoroError(err)
    return false
  }
}

function opens(bytes: Uint8Array): boolean {
  try {
    release(rebuilt([bytes]))
    return true
  } catch {
    return false
  }
}

/** The stored rows of a doc do not load. Costs that doc its turn, never the sync of the others. */
class DamagedDoc extends Error {}

export const RESTART_MESSAGE = 'Slate must be restarted before it can sync again'

/**
 * Ends the run, as an error, once Loro has failed too often in this process for a failure to say anything about the
 * doc at hand. Nothing after it is stored, skipped or marked as seen; the next start of the app goes on from there.
 */
function assertLoroSound(): void {
  if (loroIsWorn()) throw new Error(RESTART_MESSAGE)
}

/** Whether everything Slate shows of a doc can be read: what the page editor, or the notebook's tree, would ask for. */
function readsWhole(docId: string, doc: LoroDoc): boolean {
  try {
    if (isPage(docId)) {
      const page = new PageDoc(doc)
      for (const box of page.listBoxes()) page.boxContent(box.id)
    } else {
      const notebook = new NotebookDoc(doc)
      notebook.items()
      notebook.openOn()
    }
    return true
  } catch (err) {
    noteLoroError(err)
    return false
  }
}

/** Frees what Loro handed out. A doc that a failed read left borrowed cannot be freed, and must not fail the sync. */
function release(...handles: Array<{ free(): void }>): void {
  for (const handle of handles) {
    try {
      handle.free()
    } catch {
      continue
    }
  }
}

function statusOf(err: unknown): SyncStatus {
  const e = err as { offline?: unknown; status?: unknown } | null
  if (e?.offline === true) return 'offline'
  if (e?.status === 401) return 'signed-out'
  return 'error'
}

/**
 * Syncs this device's docs through a shared drive. Each device writes only its own files under
 * `docs/<doc>/<device>/`: immutable update chunks, and a snapshot that replaces them when they
 * pile up. Everyone else's files are imported; Loro makes the order of imports irrelevant.
 */
export class SyncEngine {
  private readonly local: LocalStore
  private readonly remote: RemoteDrive
  private readonly deviceId: string
  private readonly deviceName: string
  private readonly platform: string
  private readonly compactAfter: number
  private readonly appVersion: string | undefined
  private readonly capabilities: Record<string, number>
  private readonly beforeUpload: (() => Promise<void>) | undefined
  private signal: AbortSignal | undefined
  /** `forgetPushed` ran since the current sync read its cursor: that sync must not write the cursor back. */
  private forgotten = false
  /** This run's answer to "which devices on the remote are older than 0.8", read once and only when needed. */
  private olderDevices: Promise<string[]> | undefined
  /** Docs whose snapshot did not open: not compacted again by this engine (see `exportVerifiedSnapshot`). */
  private readonly refusedCompaction = new Set<string>()
  /** Docs whose rows did not load, or whose last synced state could not be rebuilt: not tried again by this engine. */
  private readonly unloadable = new Set<string>()
  private readonly incomparable = new Set<string>()

  constructor(opts: SyncEngineOptions) {
    this.local = opts.local
    this.remote = opts.remote
    this.deviceId = opts.deviceId
    this.deviceName = opts.deviceName
    this.platform = opts.platform ?? ''
    this.compactAfter = opts.compactAfter ?? 50
    this.appVersion = opts.appVersion
    this.capabilities = opts.capabilities ?? {}
    this.beforeUpload = opts.beforeUpload
  }

  /**
   * Every failure becomes the report's status, except an abort through `signal`, which throws
   * `SyncAborted`. It is checked before each transfer and an aborted transfer is abandoned, so
   * the bookkeeping after it is never written.
   */
  async syncOnce(opts: { signal?: AbortSignal } = {}): Promise<SyncReport> {
    const counts: Counts = { pushed: 0, pulled: 0, conflicts: 0 }
    this.signal = opts.signal
    try {
      assertLoroSound()
      // Every write below (uploads and removals alike) comes after this.
      await this.beforeUpload?.()
      const pushedAt = new Map<string, Uint8Array>()
      this.forgotten = false
      this.olderDevices = undefined
      const changed = await this.changedDocs()
      const held = new Set(await this.jsonMeta<string[]>(META.held, []))
      for (const docId of new Set([...changed.ids, ...held])) {
        let version: Uint8Array | null
        try {
          version = await this.pushDoc(docId, counts)
        } catch (err) {
          if (!(err instanceof DamagedDoc)) throw err
          // Its edits are not sent, so every run considers it again until one can load it.
          held.add(docId)
          await this.noteDamaged(docId)
          continue
        }
        if (version === null) {
          held.add(docId)
          continue
        }
        held.delete(docId)
        pushedAt.set(docId, version)
      }
      await this.holdErased(held)
      await this.pushBlobs()
      await this.writeDevice()
      await this.flush()
      await this.pull(counts, pushedAt, changed.seq)
      await this.flush()
      return { status: 'idle-synced', ...counts, at: Date.now() }
    } catch (err) {
      if (err instanceof SyncAborted || opts.signal?.aborted) throw new SyncAborted()
      return { status: statusOf(err), message: err instanceof Error ? err.message : String(err), ...counts, at: Date.now() }
    }
  }

  /**
   * The docs this run must consider. Every doc, when no cursor is stored (the first sync against
   * this remote, after `forgetPushed`, or after a `selfCheck` reset); otherwise only the docs
   * appended to since the cursor. Loading every doc is what costs seconds on a large vault (F3).
   */
  private async changedDocs(): Promise<{ ids: string[]; seq: number }> {
    const raw = await this.local.getMeta(META.changed)
    return this.local.changedDocIds(raw === undefined || raw === '' ? null : Number(raw))
  }

  /** Like every other call on the drive: abandoned when the signal aborts, never awaited past it. */
  private flush(): Promise<void> {
    return this.transfer(async () => {
      await this.remote.flush?.(this.signal)
    })
  }

  /** Rejects as soon as the signal aborts, leaving `work` to finish unobserved. */
  private transfer<T>(work: () => Promise<T>): Promise<T> {
    const signal = this.signal
    if (!signal) return work()
    if (signal.aborted) return Promise.reject(new SyncAborted())
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => reject(new SyncAborted())
      signal.addEventListener('abort', onAbort, { once: true })
      work()
        .then(resolve, reject)
        .finally(() => signal.removeEventListener('abort', onAbort))
    })
  }

  private async load(docId: string): Promise<LoroDoc> {
    return (await this.loadWithStatus(docId)).doc
  }

  private async loadWithStatus(docId: string): Promise<{ doc: LoroDoc; parts: Uint8Array[]; pending: boolean }> {
    if (this.unloadable.has(docId)) throw new DamagedDoc(docId)
    const parts = await this.local.loadDoc(docId)
    const doc = new LoroDoc()
    try {
      const status = importParts(doc, parts)
      return { doc, parts, pending: status.pending !== null && status.pending.size > 0 }
    } catch (err) {
      noteLoroError(err)
      release(doc)
      assertLoroSound()
      this.unloadable.add(docId)
      throw new DamagedDoc(docId)
    }
  }

  /** Says once, for each doc, that it holds something from another device that cannot be fully read. */
  private async noteDamaged(docId: string): Promise<void> {
    if ((await this.local.getMeta(META.damaged(docId))) !== undefined) return
    await this.local.setMeta(META.damaged(docId), '1')
    await this.local.notify(DAMAGED_DOC_MESSAGE)
  }

  private async pushedVersion(docId: string): Promise<VersionVector> {
    const bytes = await this.local.getBytesMeta(META.pushed(docId))
    return bytes ? VersionVector.decode(bytes) : new VersionVector(null)
  }

  private async jsonMeta<T>(key: string, fallback: T): Promise<T> {
    const raw = await this.local.getMeta(key)
    return raw === undefined ? fallback : (JSON.parse(raw) as T)
  }

  /**
   * The names of the devices whose record on the remote says a Slate older than 0.8. A record without a version is
   * not counted: only builds that write one can be told apart.
   */
  private readOlderDevices(): Promise<string[]> {
    this.olderDevices ??= (async () => {
      const names: string[] = []
      const page = await this.transfer(() => this.remote.delta(null, this.signal))
      for (const item of page.items) {
        if (item.deleted || !/^devices\/[^/]+\.json$/.test(item.path) || item.path === `devices/${this.deviceId}.json`) continue
        if (item.size !== undefined && item.size > MAX_DEVICE_RECORD_BYTES) continue
        try {
          const bytes = await this.transfer(() => this.remote.download(item.path, this.signal))
          if (bytes.byteLength > MAX_DEVICE_RECORD_BYTES) continue
          const r = JSON.parse(new TextDecoder().decode(bytes)) as { name?: unknown; appVersion?: unknown }
          if (typeof r.appVersion === 'string' && olderThan(r.appVersion, ERASED_NEEDS)) names.push(shownDeviceName(r.name))
        } catch (e) {
          if (e instanceof SyncAborted) throw e
          // A record this device cannot read says nothing about its version.
        }
      }
      return names.sort()
    })()
    return this.olderDevices
  }

  /** Keeps the erased docs that wait for the next run, and says once what they wait for. */
  private async holdErased(held: Set<string>): Promise<void> {
    await this.local.setMeta(META.held, JSON.stringify([...held]))
    // A doc held because it did not load, or for its own snapshot (`compact`), waits for no device.
    const erased = [...held].some((docId) => !this.unloadable.has(docId))
    const older = erased ? await this.readOlderDevices() : []
    const kept = [...held].some((docId) => this.refusedCompaction.has(docId))
    const message = older.length > 0 ? erasedWaitsMessage(older) : kept ? ERASED_KEPT_HERE_MESSAGE : ''
    if (message === ((await this.local.getMeta(META.heldNotice)) ?? '')) return
    await this.local.setMeta(META.heldNotice, message)
    if (message !== '') await this.local.notify(message)
  }

  /**
   * Returns the doc version it considered, encoded, or null for an erased doc that waits: for older devices to
   * update, or for a snapshot of it that opens.
   * Frees the doc and versions it loaded: Loro's heap never shrinks, so what waits for a collection is kept for good.
   */
  private async pushDoc(docId: string, counts: Counts): Promise<Uint8Array | null> {
    await this.removeStale(docId)
    const doc = await this.load(docId)
    const pushed = await this.pushedVersion(docId)
    const version = doc.oplogVersion()
    try {
      return await this.pushLoaded(docId, doc, pushed, version, counts)
    } finally {
      release(version, pushed, doc)
    }
  }

  private async pushLoaded(docId: string, doc: LoroDoc, pushed: VersionVector, version: VersionVector, counts: Counts): Promise<Uint8Array | null> {
    if (!ahead(version, pushed)) return version.encode()

    const seq = Number((await this.local.getMeta(META.seq(docId))) ?? 0) + 1
    if (doc.isShallow() && withHandles((h) => ahead(h.own(doc.shallowSinceVV()), pushed))) {
      if ((await this.readOlderDevices()).length > 0) return null
      // The history was erased (GDPR-04) past what was pushed: no update from `pushed` can be made any more, so the
      // doc goes up whole, as the snapshot that replaces this device's files for it.
      if (!(await this.compact(docId, doc, seq, await this.jsonMeta<string[]>(META.chunks(docId), [])))) return null
      await this.local.setBytesMeta(META.pushed(docId), version.encode())
      counts.pushed++
      return version.encode()
    }
    const path = chunkPath(docId, this.deviceId, seq)
    await this.transfer(() => this.remote.upload(path, doc.export({ mode: 'update', from: pushed }), this.signal))
    const chunks = [...(await this.jsonMeta<string[]>(META.chunks(docId), [])), path]
    await this.local.setMeta(META.seq(docId), String(seq))
    await this.local.setMeta(META.chunks(docId), JSON.stringify(chunks))
    await this.local.setBytesMeta(META.pushed(docId), version.encode())
    counts.pushed++

    if (chunks.length > this.compactAfter) await this.compact(docId, doc, seq + 1, chunks)
    return version.encode()
  }

  /**
   * Replaces this device's chunks for a doc with one snapshot. The snapshot is uploaded before
   * anything is removed, so a reader always finds either the chunks or a file covering them.
   * Returns false, with nothing uploaded or removed, when the snapshot would not open again; this engine then
   * leaves the doc's chunks as they are.
   */
  private async compact(docId: string, doc: LoroDoc, seq: number, chunks: string[]): Promise<boolean> {
    if (this.refusedCompaction.has(docId)) return false
    const snapshot = exportVerifiedSnapshot(doc)
    if (snapshot === null) {
      this.refusedCompaction.add(docId)
      return false
    }
    const path = snapshotPath(docId, this.deviceId, seq)
    await this.transfer(() => this.remote.upload(path, snapshot, this.signal))
    const previous = await this.local.getMeta(META.snapshot(docId))
    const stale = [...(await this.jsonMeta<string[]>(META.stale(docId), [])), ...chunks, ...(previous ? [previous] : [])]
    await this.local.setMeta(META.seq(docId), String(seq))
    await this.local.setMeta(META.snapshot(docId), path)
    await this.local.setMeta(META.chunks(docId), '[]')
    await this.local.setMeta(META.stale(docId), JSON.stringify(stale))
    await this.removeStale(docId)
    return true
  }

  /** Removes files a snapshot superseded; what an interrupted sync left is retried next time. */
  private async removeStale(docId: string): Promise<void> {
    const stale = await this.jsonMeta<string[]>(META.stale(docId), [])
    while (stale.length > 0) {
      await this.transfer(() => this.remote.remove(stale[0]!, this.signal))
      stale.shift()
      await this.local.setMeta(META.stale(docId), JSON.stringify(stale))
    }
  }

  private async pushBlobs(): Promise<void> {
    for (const name of await this.local.unsyncedBlobNames()) {
      const bytes = await this.local.readBlob(name)
      await this.transfer(() => this.remote.upload(`blobs/${name}`, bytes, this.signal))
      await this.local.markBlobSynced(name)
    }
  }

  /**
   * Forgets what was pushed of every doc, so the next sync pushes each doc whole, other devices' ops included: after
   * a remote's history was replaced and its clone dropped (what was only in that clone is gone), or when a key
   * rotation must re-push notes pulled under the old keys (C9).
   */
  async forgetPushed(): Promise<void> {
    this.forgotten = true
    for (const docId of await this.local.docIds()) await this.local.setBytesMeta(META.pushed(docId), encoded(new VersionVector(null)))
    await this.local.setMeta(META.changed, '')
  }

  private async writeDevice(): Promise<void> {
    // A rewrite per sync would be a commit per sync on git, so lastSeen is refreshed daily.
    const content = JSON.stringify({ ...this.capabilities, name: this.deviceName, platform: this.platform, appVersion: this.appVersion })
    const last = await this.jsonMeta<{ content: string; at: number } | null>(META.device, null)
    const now = Date.now()
    if (last && last.content === content && now - last.at < DAY_MS) return
    const record = { ...(JSON.parse(content) as object), lastSeen: now }
    await this.transfer(() => this.remote.upload(`devices/${this.deviceId}.json`, new TextEncoder().encode(JSON.stringify(record)), this.signal))
    await this.local.setMeta(META.device, JSON.stringify({ content, at: now }))
  }

  private async pullState(docId: string): Promise<PullState> {
    const { doc, parts, pending } = await this.loadWithStatus(docId)
    const state: PullState = {
      doc,
      parts: [...parts],
      unreadable: false,
      empty: parts.length === 0,
      pending,
      before: doc.oplogVersion(),
      pushed: await this.pushedVersion(docId),
      localEdited: new Set(),
      base: undefined,
      remote: [],
      baseBytes: await this.local.getBytesMeta(META.base(docId)),
      taken: new Map(),
      resumed: false,
      conflicts: new Map(),
      restores: new Map()
    }
    const { baseBytes } = state
    if (!baseBytes) return state
    // Deleted here since that sync: nothing to compare, and nothing to put a box back on.
    if (state.empty) return state
    const left = await this.jsonMeta<Unsettled | null>(META.unsettled(docId), null)
    if (left !== null && left.base === base64(baseBytes)) {
      state.resumed = true
      state.taken = new Map(left.taken)
      state.conflicts = new Map(left.conflicts)
      state.restores = new Map(left.restores)
    }
    try {
      if (this.incomparable.has(docId)) throw new Error('Not comparable')
      this.readBase(state, baseBytes)
    } catch (err) {
      noteLoroError(err)
      assertLoroSound()
      if (!this.incomparable.has(docId)) {
        this.incomparable.add(docId)
        // Go on from what is stored, not from a doc whose comparison did not finish.
        const fresh = rebuilt(state.parts)
        release(state.doc)
        state.doc = fresh
      }
      // Which boxes were edited here is unknown. The other devices' edits still merge. No conflict is listed, as there
      // is no "theirs" to show, but when this device did edit the page, every box counts as edited here: one deleted
      // elsewhere is put back.
      state.base = undefined
      state.localEdited = new Set()
      if (isPage(docId) && withHandles((h) => ahead(state.before, h.own(VersionVector.decode(baseBytes)))))
        try {
          state.localEdited = new Set(new PageDoc(state.doc).listBoxes().map((box) => box.id))
        } catch (err) {
          noteLoroError(err)
          state.unreadable = true
        }
      await this.noteDamaged(docId)
    }
    if (left !== null && state.resumed) for (const id of left.localEdited) state.localEdited.add(id)
    return state
  }

  /**
   * Writes down what this pull knows of a doc, `coming` included, before `coming` is stored. A doc this device never
   * finished a sync of has nothing "mine" to lose. The list of docs is written first: a doc on it without a record
   * is harmless.
   */
  private async noteUnsettled(docId: string, state: PullState, coming: Uint8Array | null, listed: Set<string>): Promise<void> {
    if (!state.baseBytes) return
    if (coming) advance(state.taken, endOf(coming))
    if (!listed.has(docId)) {
      listed.add(docId)
      await this.local.setMeta(META.unsettledDocs, JSON.stringify([...listed]))
    }
    const note: Unsettled = {
      base: base64(state.baseBytes),
      taken: [...state.taken],
      localEdited: [...state.localEdited],
      conflicts: [...state.conflicts],
      restores: [...state.restores]
    }
    await this.local.setMeta(META.unsettled(docId), JSON.stringify(note))
  }

  /**
   * Finds the doc's version at this device's last finished sync, and the boxes edited here since. What a pull that was
   * cut off stored since then is not an edit made here.
   */
  private readBase(state: PullState, baseBytes: Uint8Array): void {
    const { doc } = state
    /** `base` with the files taken in since. */
    const known = (h: Handles, base: VersionVector) => (state.taken.size === 0 ? base : h.own(asVersion(this.within(doc, advance(versionMap(base), state.taken)))))
    if (doc.isShallow()) {
      // A base from before the history was erased reads as the shallow point: every edit since is "mine".
      const at = withHandles((h) => {
        const base = h.own(VersionVector.decode(baseBytes))
        if (ahead(h.own(doc.shallowSinceVV()), base)) return { base: doc.shallowSinceFrontiers(), known: doc.shallowSinceFrontiers() }
        return { base: doc.vvToFrontiers(base), known: doc.vvToFrontiers(known(h, base)) }
      })
      state.localEdited = boxesChangedSince(doc, at.known).contentEdited
      state.base = at.base
      return
    }
    state.localEdited = withHandles((h) => {
      const base = h.own(VersionVector.decode(baseBytes))
      state.base = doc.vvToFrontiers(base)
      const from = known(h, base)
      return boxesTouched(h.own(doc.forkAt(doc.vvToFrontiers(from))), doc.export({ mode: 'update', from })).contentEdited
    })
  }

  /** `vv` without what `doc` does not hold: a file can name more than could be taken in. */
  private within(doc: LoroDoc, vv: Map<string, number>): Map<string, number> {
    const held = withHandles((h) => versionMap(h.own(doc.oplogVersion())))
    return new Map([...vv].flatMap(([peer, counter]) => (held.has(peer) ? [[peer, Math.min(counter, held.get(peer)!)]] : [])))
  }

  /**
   * Imports another device's file into the doc being pulled, noting conflicts first. Throws, with the doc as it was,
   * for bytes Loro refuses and for a file that leaves a doc unreadable that read whole without it.
   */
  private takeIn(docId: string, state: PullState, bytes: Uint8Array, device: string): void {
    const conflicts = new Map(state.conflicts)
    const restores = new Map(state.restores)
    const undo = () => {
      state.conflicts = conflicts
      state.restores = restores
    }
    try {
      this.detect(state, bytes, device)
    } catch (err) {
      noteLoroError(err)
      // Bytes Loro refuses are refused again below. A doc that cannot be compared still takes the edit in.
      undo()
    }
    try {
      // Rows are loaded together, which checks more than importing one by one: whatever is not plainly an update goes
      // in only if the doc still loads with it.
      if (blobMode(bytes, false) !== 'update') release(rebuilt([...state.parts, bytes]))
      state.doc.import(bytes)
    } catch (err) {
      noteLoroError(err)
      undo()
      // Go on from what is stored, not from a doc whose import did not finish.
      if (blobMode(bytes, true) !== null) {
        const without = rebuilt(state.parts)
        release(state.doc)
        state.doc = without
      }
      throw err
    }
    if (!state.unreadable && !readsWhole(docId, state.doc)) {
      const without = rebuilt(state.parts)
      if (readsWhole(docId, without)) {
        release(state.doc)
        state.doc = without
        undo()
        throw new Error('The file leaves the doc unreadable')
      }
      release(without)
      state.unreadable = true
    }
    state.parts.push(bytes)
  }

  /** Notes, before `bytes` is imported, the boxes it touches that this device also edited. */
  private detect(state: PullState, bytes: Uint8Array, device: string): void {
    if (state.localEdited.size === 0) return
    const touched = boxesTouched(state.doc, bytes)
    const page = new PageDoc(state.doc)
    for (const id of touched.contentEdited) {
      if (!state.localEdited.has(id)) continue
      if (!state.base) continue
      const known = state.conflicts.get(id)
      state.conflicts.set(id, { id: known?.id ?? newId(), mine: known?.mine ?? boxMarkdown(state.doc, id), device })
    }
    for (const id of touched.deleted) {
      const box = page.getBox(id)
      if (!state.localEdited.has(id) || state.restores.has(id) || !box) continue
      state.restores.set(id, { as: newId(), box, content: page.boxContent(id) })
    }
  }

  /** Each conflicted box as the other devices left it: the doc at the last sync plus this pull's remote updates. */
  private theirs(state: PullState): Map<string, string> {
    const { base } = state
    if (!base || state.conflicts.size === 0) return new Map()
    return withHandles((h) => {
      if (state.doc.isShallow() || state.resumed) {
        // No fork at `base` to import into, or not every file to import: the version holding `base` and the remote ops
        // since is checked out instead.
        const vv = advance(new Map(versionMap(h.own(state.doc.frontiersToVV(base)))), state.taken)
        for (const bytes of state.remote) advance(vv, endOf(bytes))
        const at = state.doc.vvToFrontiers(h.own(asVersion(this.within(state.doc, vv))))
        const remoteOnly = h.own(state.doc.fork())
        remoteOnly.checkout(at)
        return new Map([...state.conflicts.keys()].map((boxId) => [boxId, boxMarkdown(remoteOnly, boxId)]))
      }
      const remoteOnly = h.own(state.doc.forkAt(base))
      for (const bytes of state.remote) remoteOnly.import(bytes)
      return new Map([...state.conflicts.keys()].map((boxId) => [boxId, boxMarkdown(remoteOnly, boxId)]))
    })
  }

  private async settle(docId: string, state: PullState, counts: Counts, listed: Set<string>): Promise<void> {
    // Everything pulled is stored by now. What cannot be compared or put back is reported, and stops nothing else.
    let conflicts: ConflictRecord[] = []
    let restored: { boxes: number; update: Uint8Array } | null = null
    try {
      conflicts = this.conflictsOf(docId, state)
    } catch (err) {
      noteLoroError(err)
      await this.noteDamaged(docId)
    }
    for (const conflict of conflicts) {
      await this.local.addConflict(conflict)
      counts.conflicts++
    }
    if (state.conflicts.size > 0) {
      state.conflicts = new Map()
      await this.noteUnsettled(docId, state, null, listed)
    }
    try {
      restored = this.restoreBoxes(state)
    } catch (err) {
      noteLoroError(err)
      await this.noteDamaged(docId)
    }
    if (!restored) return
    await this.local.appendRemote(docId, restored.update)
    state.restores = new Map()
    await this.noteUnsettled(docId, state, null, listed)
    for (let i = 0; i < restored.boxes; i++) await this.local.notify(RESTORED_MESSAGE)
  }

  private conflictsOf(docId: string, state: PullState): ConflictRecord[] {
    const theirs = this.theirs(state)
    return [...state.conflicts].map(([boxId, { id, mine, device }]) => ({
      id,
      pageId: docId,
      boxId,
      device,
      mine,
      theirs: theirs.get(boxId) ?? '',
      merged: boxMarkdown(state.doc, boxId),
      at: Date.now()
    }))
  }

  /** Puts back the boxes deleted elsewhere while edited here, as the update to store; null when there are none. */
  private restoreBoxes(state: PullState): { boxes: number; update: Uint8Array } | null {
    if (state.restores.size === 0) return null
    const page = new PageDoc(state.doc)
    const missing = [...state.restores.values()].filter(({ as, box }) => !page.getBox(box.id) && !page.getBox(as))
    if (missing.length === 0) return null
    // A new local change (fresh box ids), so it goes out with this device's next push.
    return withHandles((h) => {
      const from = h.own(state.doc.oplogVersion())
      page.addBoxCopies(
        missing.map(({ box, content }) => ({ x: box.x, y: box.y, width: box.width, private: box.private, content: content?.content ?? [] })),
        missing.map(({ as }) => as),
      )
      return { boxes: missing.length, update: state.doc.export({ mode: 'update', from }) }
    })
  }

  /** `changedSeq` is the cursor to store once the docs in `pushedAt` have had their `base` moved. */
  private async pull(counts: Counts, pushedAt: Map<string, Uint8Array>, changedSeq: number): Promise<void> {
    const cursor = (await this.local.getMeta(META.cursor)) ?? null
    const page = await this.transfer(() => this.remote.delta(cursor, this.signal))
    const states = new Map<string, PullState>()
    try {
      const ownDeleted = new Set<string>()
      const ownPresent = new Set<string>()
      let unverified = 0
      const erasedHere = new Set<string>()
      const unsettled = new Set(await this.jsonMeta<string[]>(META.unsettledDocs, []))
      // Snapshots first: an erased history's snapshot must be a doc's first row, before the chunks built on it.
      const items = [...page.items].sort((x, y) => Number(!x.path.includes('/snapshot-')) - Number(!y.path.includes('/snapshot-')))
      for (const item of items) {
        if (!item.isFile) continue
        const parsed = parseRemotePath(item.path)
        if (parsed.kind !== 'chunk' && parsed.kind !== 'snapshot') continue
        if (parsed.deviceId === this.deviceId) {
          ;(item.deleted ? ownDeleted : ownPresent).add(item.path)
          continue
        }
        if (item.deleted || (await this.local.seen(item.id, item.eTag))) continue
        assertLoroSound()
        // A remote names folders, so it could name a document Slate never made; that file is refused unfetched
        // and counted in the notice, and the rest of the listing still syncs.
        if (!isDocId(parsed.docId) || (item.size !== undefined && item.size > MAX_FILE_BYTES)) {
          await this.local.markSeen(item.id, item.eTag)
          unverified++
          continue
        }
        let bytes: Uint8Array
        try {
          bytes = await this.transfer(() => this.remote.download(item.path, this.signal))
        } catch (err) {
          // Compacted away since the listing; the snapshot that replaced it is in this delta too.
          if ((err as { status?: unknown }).status === 404) continue
          if ((err as { unverifiable?: unknown }).unverifiable === true) {
            await this.local.markSeen(item.id, item.eTag)
            unverified++
            continue
          }
          throw err
        }
        let state = states.get(parsed.docId)
        if (!state) {
          try {
            state = await this.pullState(parsed.docId)
          } catch (err) {
            if (!(err instanceof DamagedDoc)) throw err
            // What is stored of this doc does not load: an edit that opens by itself is kept beside it.
            if (opens(bytes)) await this.local.appendRemote(parsed.docId, bytes)
            await this.local.markSeen(item.id, item.eTag)
            await this.noteDamaged(parsed.docId)
            continue
          }
          states.set(parsed.docId, state)
        }
        const shallow = parsed.kind === 'snapshot' && !state.empty ? shallowRange(bytes) : null
        if (shallow) {
          let outcome: 'taken' | 'kept' | 'unreadable'
          try {
            outcome = await this.takeErased(parsed.docId, state, bytes, shallow, parsed.deviceId, counts, unsettled)
          } catch (err) {
            noteLoroError(err)
            // The header read with its checksum unchecked: a damaged or hostile body throws here, and is skipped like
            // any unverifiable file rather than failing this and every later run on it.
            outcome = 'unreadable'
          } finally {
            shallow.since.free()
            shallow.end.free()
          }
          await this.local.markSeen(item.id, item.eTag)
          if (outcome === 'taken') counts.pulled++
          if (outcome === 'unreadable') unverified++
          continue
        }
        try {
          this.takeIn(parsed.docId, state, bytes, parsed.deviceId)
        } catch {
          await this.local.markSeen(item.id, item.eTag)
          if (state.doc.isShallow() && shallowRange(bytes) === null && blobMode(bytes, false) !== null) {
            // Another device's edit that builds on history erased here: it stays on that device, and is reported.
            if (!erasedHere.has(parsed.docId)) await this.local.notify(ERASED_HERE_MESSAGE)
            erasedHere.add(parsed.docId)
            continue
          }
          await yieldToEventLoop()
          // Bytes that are not a Loro update, or that would leave the doc unreadable, are skipped like unverifiable ones.
          unverified++
          continue
        }
        state.empty = false
        // Nothing edited here since the last sync: no conflict can arise, so nothing is kept for "theirs".
        if (state.localEdited.size > 0) state.remote.push(bytes)
        await this.noteUnsettled(parsed.docId, state, bytes, unsettled)
        await this.local.appendRemote(parsed.docId, bytes)
        await this.local.markSeen(item.id, item.eTag)
        counts.pulled++
        await yieldToEventLoop()
      }
      // Docs an earlier pull was cut off in, with nothing new this time.
      for (const docId of unsettled) {
        if (states.has(docId)) continue
        try {
          states.set(docId, await this.pullState(docId))
        } catch (err) {
          // Stays on the list for a run that can load it.
          if (!(err instanceof DamagedDoc)) throw err
        }
      }
      await this.local.setMeta(META.cursor, page.cursor)
      for (const [docId, state] of states) {
        // Deleted here since that pull was cut off: there is nothing to put a box back on.
        const gone = unsettled.has(docId) && state.parts.length === 0
        const pushed = encoded(this.afterPull(state))
        const base = encoded(state.doc.oplogVersion())
        if (state.unreadable) await this.noteDamaged(docId)
        // Before `base` moves, which voids the record of what there is to settle.
        if (!gone) {
          await this.settle(docId, state, counts, unsettled)
          await this.local.setBytesMeta(META.pushed(docId), pushed)
          await this.local.setBytesMeta(META.base(docId), base)
        }
        if (unsettled.has(docId)) await this.local.setMeta(META.unsettled(docId), 'null')
      }
      if (unsettled.size > 0) await this.local.setMeta(META.unsettledDocs, JSON.stringify([...unsettled].filter((docId) => !states.has(docId))))
      for (const [docId, bytes] of pushedAt) {
        if (states.has(docId)) continue
        const stored = await this.local.getBytesMeta(META.base(docId))
        if (!stored || stored.length !== bytes.length || stored.some((b, i) => b !== bytes[i])) {
          await this.local.setBytesMeta(META.base(docId), bytes)
        }
      }
      // Not when the pushes landed: a run whose pull then threw would leave those docs out of every later `pushedAt`,
      // and their pushed edits would stay "mine" however many syncs finished. Before `selfCheck`, which may reset it.
      if (!this.forgotten) await this.local.setMeta(META.changed, String(changedSeq))
      await this.selfCheck(ownDeleted, cursor === null ? ownPresent : undefined)
      if (unverified > 0) await this.local.notify(unverifiedMessage(unverified))
    } finally {
      // Each doc this pull loaded, and the versions read with it: left to a collection, they stay in Loro's heap.
      for (const state of states.values()) {
        release(state.before, state.pushed, state.doc)
      }
    }
  }

  /**
   * Takes in another device's shallow snapshot (a history it erased, GDPR-04) when this device already holds
   * part of the doc. It merges as any import does when this device holds every op before the shallow point. It
   * replaces the stored doc when this device holds nothing the snapshot lacks. Otherwise it cannot go in
   * without losing something: the doc stays as it is, and the person is told, with each differing box of a
   * page listed as a conflict.
   */
  private async takeErased(
    docId: string,
    state: PullState,
    bytes: Uint8Array,
    range: { since: VersionVector; end: VersionVector },
    device: string,
    counts: Counts,
    unsettled: Set<string>
  ): Promise<'taken' | 'kept'> {
    const before = state.doc.oplogVersion()
    try {
      return await this.takeErasedFrom(before, docId, state, bytes, range, device, counts, unsettled)
    } finally {
      before.free()
    }
  }

  private async takeErasedFrom(
    before: VersionVector,
    docId: string,
    state: PullState,
    bytes: Uint8Array,
    range: { since: VersionVector; end: VersionVector },
    device: string,
    counts: Counts,
    unsettled: Set<string>
  ): Promise<'taken' | 'kept'> {
    // Such a snapshot stands on its own, so one that does not read whole on its own is damaged: refused by the caller.
    const alone = new LoroDoc()
    try {
      alone.import(bytes)
      if (!readsWhole(docId, alone)) throw new Error('The snapshot does not read whole')
    } finally {
      release(alone)
    }
    if (!ahead(range.since, before) && withHandles((h) => importsCleanly(h.own(state.doc.fork()), bytes))) {
      this.takeIn(docId, state, bytes, device)
      if (state.localEdited.size > 0) state.remote.push(bytes)
      await this.noteUnsettled(docId, state, bytes, unsettled)
      // As an update, not the snapshot: a shallow snapshot after other rows is not one every loader reads.
      if (withHandles((h) => ahead(h.own(state.doc.oplogVersion()), before))) await this.local.appendRemote(docId, state.doc.export({ mode: 'update', from: before }))
      return 'taken'
    }
    const adoptable = !ahead(before, range.end) && !state.pending && state.conflicts.size === 0 && state.restores.size === 0
    if (adoptable && this.local.replaceDoc && (await this.local.replaceDoc(docId, bytes, range.end.encode()))) {
      state.doc.free()
      state.doc = new LoroDoc()
      state.doc.import(bytes)
      state.parts = [bytes]
      state.unreadable = false
      // Every op this device had is in the snapshot, which is on the remote: nothing of it is left to push.
      state.before.free()
      state.pushed.free()
      state.before = state.doc.oplogVersion()
      state.pushed = state.doc.oplogVersion()
      state.localEdited = new Set()
      state.base = undefined
      state.baseBytes = undefined
      state.taken = new Map()
      state.resumed = false
      state.remote = []
      return 'taken'
    }
    if (isPage(docId)) {
      const theirs = new LoroDoc()
      try {
        theirs.import(bytes)
        const ids = new Set([...new PageDoc(state.doc).listBoxes(), ...new PageDoc(theirs).listBoxes()].map((b) => b.id))
        for (const boxId of ids) {
          const mine = boxMarkdown(state.doc, boxId)
          const other = boxMarkdown(theirs, boxId)
          if (mine === other) continue
          await this.local.addConflict({ id: newId(), pageId: docId, boxId, device, mine, theirs: other, merged: mine, at: Date.now() })
          counts.conflicts++
        }
      } finally {
        theirs.free()
      }
    }
    await this.local.notify(ERASED_ELSEWHERE_MESSAGE)
    return 'kept'
  }

  /**
   * §5.5: a file of ours that the remote lost (deleted, or absent from a full listing) is pushed
   * again by forgetting what was pushed, so the next push uploads the whole doc.
   */
  private async selfCheck(deleted: Set<string>, present: Set<string> | undefined): Promise<void> {
    if (deleted.size === 0 && present === undefined) return
    // Rare, and it must see every doc: a doc this run never loaded can still be the one the remote lost.
    for (const docId of await this.local.docIds()) {
      const snapshot = await this.local.getMeta(META.snapshot(docId))
      const believed = [...(await this.jsonMeta<string[]>(META.chunks(docId), [])), ...(snapshot ? [snapshot] : [])]
      if (!believed.some((p) => deleted.has(p) || (present !== undefined && !present.has(p)))) continue
      await this.local.setBytesMeta(META.pushed(docId), encoded(new VersionVector(null)))
      // The reset doc is not necessarily one that was appended to, so the next run scans in full.
      await this.local.setMeta(META.changed, '')
    }
  }

  /**
   * What counts as pushed once remote files are imported: every peer's ops up to what the doc now
   * holds, except peers with ops still unpushed from before the pull. Those are this device's
   * own sessions; their next push must still carry them. Remote ops are never uploaded again.
   */
  private afterPull(state: PullState): VersionVector {
    const before = versionMap(state.before)
    const pushed = versionMap(state.pushed)
    const next = new Map(pushed)
    for (const [peer, counter] of withHandles((h) => versionMap(h.own(state.doc.oplogVersion())))) {
      if ((before.get(peer) ?? 0) > (pushed.get(peer) ?? 0)) continue
      next.set(peer, Math.max(counter, pushed.get(peer) ?? 0))
    }
    return asVersion(next)
  }
}
