import { decodeImportBlobMeta, LoroDoc, VersionVector, type Frontiers } from 'loro-crdt'
import { exportVerifiedSnapshot, importParts, isDocId, newId, PageDoc, withHandles, type BoxState, type PMJSON } from '@slate/core'
import { boxesChangedSince, boxesTouched, boxMarkdown } from './conflicts'
import { chunkPath, parseRemotePath, snapshotPath } from './paths'
import type { LocalStore, RemoteDrive, SyncReport, SyncStatus } from './types'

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
  conflicts: Map<string, { mine: string; device: string }>
  /** Boxes a remote change deleted while edited here, as they were before the import. */
  restores: Map<string, { box: BoxState; content: PMJSON | null }>
}

export const RESTORED_MESSAGE = 'A box deleted on another device was restored because you edited it'
export const ERASED_ELSEWHERE_MESSAGE =
  'A page whose edit history was erased on another device could not be merged with the changes made here. Each device keeps its own version; on a page, the other version is listed as a conflict.'
export const ERASED_HERE_MESSAGE =
  'Changes another device made to a page whose edit history was erased here could not be merged. They are still on that device.'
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

const isPage = (docId: string) => docId.startsWith('page:')

/** True when `bytes` is a blob Loro recognises (an update or snapshot), whatever it holds. */
function isLoroBlob(bytes: Uint8Array): boolean {
  try {
    const meta = decodeImportBlobMeta(bytes, false)
    meta.partialStartVersionVector.free()
    meta.partialEndVersionVector.free()
    return true
  } catch {
    return false
  }
}

/** Imports into `doc` (a throwaway fork) and says whether everything attached. */
function importsCleanly(doc: LoroDoc, bytes: Uint8Array): boolean {
  try {
    const status = doc.import(bytes)
    return status.pending === null || status.pending.size === 0
  } catch {
    return false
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
  /** Docs whose snapshot did not open: not compacted again by this engine, as every failed check costs memory for good. */
  private readonly refusedCompaction = new Set<string>()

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
      // Every write below (uploads and removals alike) comes after this.
      await this.beforeUpload?.()
      const pushedAt = new Map<string, Uint8Array>()
      this.forgotten = false
      this.olderDevices = undefined
      const changed = await this.changedDocs()
      const held = new Set(await this.jsonMeta<string[]>(META.held, []))
      for (const docId of new Set([...changed.ids, ...held])) {
        const version = await this.pushDoc(docId, counts)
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

  private async loadWithStatus(docId: string): Promise<{ doc: LoroDoc; empty: boolean; pending: boolean }> {
    const doc = new LoroDoc()
    const updates = await this.local.loadDoc(docId)
    const status = importParts(doc, updates)
    return { doc, empty: updates.length === 0, pending: status.pending !== null && status.pending.size > 0 }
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
    const older = held.size > 0 ? await this.readOlderDevices() : []
    // A doc held for its own snapshot (`compact`) waits for no device, so there is none to name.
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
      version.free()
      pushed.free()
      doc.free()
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
    const { doc, empty, pending } = await this.loadWithStatus(docId)
    const state: PullState = {
      doc,
      empty,
      pending,
      before: doc.oplogVersion(),
      pushed: await this.pushedVersion(docId),
      localEdited: new Set(),
      base: undefined,
      remote: [],
      conflicts: new Map(),
      restores: new Map()
    }
    const baseBytes = await this.local.getBytesMeta(META.base(docId))
    if (baseBytes && doc.isShallow()) {
      // A base from before the history was erased reads as the shallow point: every edit since is "mine".
      const at = withHandles((h) => {
        const base = h.own(VersionVector.decode(baseBytes))
        return ahead(h.own(doc.shallowSinceVV()), base) ? doc.shallowSinceFrontiers() : doc.vvToFrontiers(base)
      })
      state.localEdited = boxesChangedSince(doc, at).contentEdited
      state.base = at
    } else if (baseBytes) {
      state.localEdited = withHandles((h) => {
        const base = h.own(VersionVector.decode(baseBytes))
        const at = doc.vvToFrontiers(base)
        state.base = at
        return boxesTouched(h.own(doc.forkAt(at)), doc.export({ mode: 'update', from: base })).contentEdited
      })
    }
    return state
  }

  /** Notes, before `bytes` is imported, the boxes it touches that this device also edited. */
  private detect(state: PullState, bytes: Uint8Array, device: string): void {
    if (state.localEdited.size === 0) return
    const touched = boxesTouched(state.doc, bytes)
    const page = new PageDoc(state.doc)
    for (const id of touched.contentEdited) {
      if (!state.localEdited.has(id)) continue
      const known = state.conflicts.get(id)
      state.conflicts.set(id, { mine: known?.mine ?? boxMarkdown(state.doc, id), device })
    }
    for (const id of touched.deleted) {
      const box = page.getBox(id)
      if (!state.localEdited.has(id) || state.restores.has(id) || !box) continue
      state.restores.set(id, { box, content: page.boxContent(id) })
    }
  }

  /** Each conflicted box as the other devices left it: the doc at the last sync plus this pull's remote updates. */
  private theirs(state: PullState): Map<string, string> {
    const { base } = state
    if (!base || state.conflicts.size === 0) return new Map()
    return withHandles((h) => {
      if (state.doc.isShallow()) {
        // No fork at `base` to import into: the version holding `base` and this pull's remote ops is checked out instead.
        const vv = new Map(versionMap(h.own(state.doc.frontiersToVV(base))))
        for (const bytes of state.remote) {
          const meta = decodeImportBlobMeta(bytes, false)
          for (const [peer, counter] of versionMap(h.own(meta.partialEndVersionVector))) vv.set(peer, Math.max(counter, vv.get(peer) ?? 0))
          h.own(meta.partialStartVersionVector)
        }
        const at = state.doc.vvToFrontiers(h.own(VersionVector.parseJSON(vv as Map<`${number}`, number>)))
        const remoteOnly = h.own(state.doc.fork())
        remoteOnly.checkout(at)
        return new Map([...state.conflicts.keys()].map((boxId) => [boxId, boxMarkdown(remoteOnly, boxId)]))
      }
      const remoteOnly = h.own(state.doc.forkAt(base))
      for (const bytes of state.remote) remoteOnly.import(bytes)
      return new Map([...state.conflicts.keys()].map((boxId) => [boxId, boxMarkdown(remoteOnly, boxId)]))
    })
  }

  private async settle(docId: string, state: PullState, counts: Counts): Promise<void> {
    const theirs = this.theirs(state)
    for (const [boxId, { mine, device }] of state.conflicts) {
      await this.local.addConflict({
        id: newId(),
        pageId: docId,
        boxId,
        device,
        mine,
        theirs: theirs.get(boxId) ?? '',
        merged: boxMarkdown(state.doc, boxId),
        at: Date.now()
      })
      counts.conflicts++
    }
    const page = new PageDoc(state.doc)
    const missing = [...state.restores.values()].filter(({ box }) => !page.getBox(box.id))
    if (missing.length === 0) return
    // A new local change (fresh box ids), so it goes out with this device's next push.
    const from = state.doc.oplogVersion()
    for (const { box, content } of missing) {
      const id = page.addBox({ x: box.x, y: box.y, width: box.width, content: content?.content ?? [] })
      if (box.private) page.updateBox(id, { private: true })
    }
    state.doc.commit()
    const update = state.doc.export({ mode: 'update', from })
    from.free()
    await this.local.appendRemote(docId, update)
    for (let i = 0; i < missing.length; i++) await this.local.notify(RESTORED_MESSAGE)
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
          state = await this.pullState(parsed.docId)
          states.set(parsed.docId, state)
        }
        const shallow = parsed.kind === 'snapshot' && !state.empty ? shallowRange(bytes) : null
        if (shallow) {
          let outcome: 'taken' | 'kept' | 'unreadable'
          try {
            outcome = await this.takeErased(parsed.docId, state, bytes, shallow, parsed.deviceId, counts)
          } catch {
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
          this.detect(state, bytes, parsed.deviceId)
          state.doc.import(bytes)
        } catch {
          await this.local.markSeen(item.id, item.eTag)
          if (state.doc.isShallow() && shallowRange(bytes) === null && isLoroBlob(bytes)) {
            // Another device's edit that builds on history erased here: it stays on that device, and is reported.
            if (!erasedHere.has(parsed.docId)) await this.local.notify(ERASED_HERE_MESSAGE)
            erasedHere.add(parsed.docId)
            continue
          }
          // Bytes that are not a Loro update (a hostile or damaged remote) are skipped like unverifiable ones.
          unverified++
          continue
        }
        state.empty = false
        // Nothing edited here since the last sync: no conflict can arise, so nothing is kept for "theirs".
        if (state.localEdited.size > 0) state.remote.push(bytes)
        await this.local.appendRemote(parsed.docId, bytes)
        await this.local.markSeen(item.id, item.eTag)
        counts.pulled++
        await yieldToEventLoop()
      }
      await this.local.setMeta(META.cursor, page.cursor)
      for (const [docId, state] of states) {
        await this.local.setBytesMeta(META.pushed(docId), encoded(this.afterPull(state)))
        await this.local.setBytesMeta(META.base(docId), encoded(state.doc.oplogVersion()))
        await this.settle(docId, state, counts)
      }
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
        state.before.free()
        state.pushed.free()
        state.doc.free()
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
    counts: Counts
  ): Promise<'taken' | 'kept'> {
    const before = state.doc.oplogVersion()
    try {
      return await this.takeErasedFrom(before, docId, state, bytes, range, device, counts)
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
    counts: Counts
  ): Promise<'taken' | 'kept'> {
    if (!ahead(range.since, before) && withHandles((h) => importsCleanly(h.own(state.doc.fork()), bytes))) {
      this.detect(state, bytes, device)
      state.doc.import(bytes)
      if (state.localEdited.size > 0) state.remote.push(bytes)
      // As an update, not the snapshot: a shallow snapshot after other rows is not one every loader reads.
      if (withHandles((h) => ahead(h.own(state.doc.oplogVersion()), before))) await this.local.appendRemote(docId, state.doc.export({ mode: 'update', from: before }))
      return 'taken'
    }
    const adoptable = !ahead(before, range.end) && !state.pending && state.conflicts.size === 0 && state.restores.size === 0
    if (adoptable && this.local.replaceDoc && (await this.local.replaceDoc(docId, bytes, range.end.encode()))) {
      state.doc.free()
      state.doc = new LoroDoc()
      state.doc.import(bytes)
      // Every op this device had is in the snapshot, which is on the remote: nothing of it is left to push.
      state.before.free()
      state.pushed.free()
      state.before = state.doc.oplogVersion()
      state.pushed = state.doc.oplogVersion()
      state.localEdited = new Set()
      state.base = undefined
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
    return VersionVector.parseJSON(next as Map<`${number}`, number>)
  }
}
