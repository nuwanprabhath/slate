import { LoroDoc, LoroList, LoroMap, LoroText, VersionVector } from 'loro-crdt'
import { importParts, PageDoc, withHandles, writeContent, type Handles } from '@slate/core'
import type { ConflictRecord, LocalStore } from '../src/types'

export type MemoryLocal = LocalStore & {
  docs: Map<string, Uint8Array[]>
  blobs: Map<string, Uint8Array>
  conflicts: ConflictRecord[]
  notes: string[]
  appendLocal(docId: string, update: Uint8Array): void
  doc(docId: string): LoroDoc
}

/**
 * A LocalStore in memory: each doc is its list of updates, as in the desktop's SQLite. `canReplace: false`
 * leaves out `replaceDoc`, as the desktop's store does.
 */
export function memoryLocal(opts: { canReplace?: boolean } = {}): MemoryLocal {
  const docs = new Map<string, Uint8Array[]>()
  const meta = new Map<string, string>()
  const bytesMeta = new Map<string, Uint8Array>()
  const seen = new Set<string>()
  const blobs = new Map<string, Uint8Array>()
  const synced = new Set<string>()
  const heads = new Map<string, number>()
  let seq = 0
  const append = (docId: string, update: Uint8Array) => {
    const list = docs.get(docId) ?? []
    list.push(update.slice())
    docs.set(docId, list)
    heads.set(docId, ++seq)
  }

  return {
    docs,
    blobs,
    conflicts: [],
    notes: [],
    appendLocal: append,
    doc(docId) {
      const doc = new LoroDoc()
      const updates = docs.get(docId) ?? []
      importParts(doc, updates)
      return doc
    },
    async docIds() {
      return [...docs.keys()]
    },
    async changedDocIds(sinceSeq) {
      if (sinceSeq === null) return { ids: [...docs.keys()], seq }
      const ids = [...heads].filter(([, at]) => at > sinceSeq).sort((a, b) => a[1] - b[1]).map(([id]) => id)
      return { ids, seq: Math.max(seq, sinceSeq) }
    },
    async loadDoc(docId) {
      return [...(docs.get(docId) ?? [])]
    },
    async appendRemote(docId, update) {
      append(docId, update)
    },
    ...(opts.canReplace === false
      ? {}
      : {
          async replaceDoc(docId: string, snapshot: Uint8Array, covers: Uint8Array) {
            const doc = new LoroDoc()
            try {
              importParts(doc, docs.get(docId) ?? [])
              const cmp = withHandles((h) => h.own(doc.oplogVersion()).compare(h.own(VersionVector.decode(covers))))
              if (cmp === undefined || cmp > 0) return false
            } finally {
              doc.free()
            }
            docs.set(docId, [snapshot.slice()])
            heads.set(docId, ++seq)
            return true
          }
        }),
    async getMeta(key) {
      return meta.get(key)
    },
    async setMeta(key, value) {
      meta.set(key, value)
    },
    async getBytesMeta(key) {
      return bytesMeta.get(key)?.slice()
    },
    async setBytesMeta(key, value) {
      bytesMeta.set(key, value.slice())
    },
    async seen(itemId, eTag) {
      return seen.has(`${itemId}\n${eTag}`)
    },
    async markSeen(itemId, eTag) {
      seen.add(`${itemId}\n${eTag}`)
    },
    async blobNames() {
      return [...blobs.keys()]
    },
    async readBlob(name) {
      const bytes = blobs.get(name)
      if (!bytes) throw new Error(`no blob ${name}`)
      return bytes
    },
    async unsyncedBlobNames() {
      return [...blobs.keys()].filter((name) => !synced.has(name))
    },
    async markBlobSynced(name) {
      synced.add(name)
    },
    async addConflict(c) {
      if (!this.conflicts.some((known) => known.id === c.id)) this.conflicts.push(c)
    },
    async notify(message) {
      this.notes.push(message)
    }
  }
}

/**
 * Edits a page as one session would: load, mutate, store the new ops as a local update. The
 * optional peer keeps seeded runs reproducible (Loro orders concurrent inserts by peer id).
 */
export function editPage<T>(local: MemoryLocal, docId: string, fn: (page: PageDoc) => T, peer?: bigint): T {
  const doc = local.doc(docId)
  try {
    if (peer !== undefined) doc.setPeerId(peer)
    return withHandles((h) => {
      const before = h.own(doc.oplogVersion())
      const result = fn(new PageDoc(doc))
      doc.commit()
      const update = doc.export({ mode: 'update', from: before })
      if (h.own(doc.oplogVersion()).compare(before) !== 0) local.appendLocal(docId, update)
      return result
    })
  } finally {
    // A fuzz property edits a fresh device every run, and Loro's heap never gives back what waits for a collection.
    doc.free()
  }
}

export function addTextBox(page: PageDoc, text: string, at = { x: 0, y: 0 }): string {
  const id = page.addBox({ ...at, width: 200 })
  withHandles((h) => writeContent(h.own(page.contentMap(id))!, [{ type: 'paragraph', content: [{ type: 'text', text }] }]))
  page.doc.commit()
  return id
}

/** The first paragraph's text container of a box written by `addTextBox`, owned by the caller's scope. */
function firstText(h: Handles, page: PageDoc, boxId: string): LoroText | undefined {
  const children = h.own(h.own(page.contentMap(boxId))?.get('children'))
  const para = children instanceof LoroList ? h.own(children.get(0)) : undefined
  const inner = para instanceof LoroMap ? h.own(para.get('children')) : undefined
  const text = inner instanceof LoroList ? h.own(inner.get(0)) : undefined
  return text instanceof LoroText ? text : undefined
}

export function appendText(page: PageDoc, boxId: string, text: string): void {
  withHandles((h) => {
    const t = firstText(h, page, boxId)
    if (!t) return
    t.insert(t.length, text)
    page.doc.commit()
  })
}

export function boxText(page: PageDoc, boxId: string): string | undefined {
  return withHandles((h) => firstText(h, page, boxId)?.toString())
}

export function deleteText(page: PageDoc, boxId: string, at: number, length: number): void {
  withHandles((h) => firstText(h, page, boxId)?.delete(at, length))
  page.doc.commit()
}
