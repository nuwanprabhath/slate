// One doc that Loro cannot fully handle costs only itself: the rest of the sync goes on, and what is stored stays.
// The failures are stubbed, each at the Loro or PageDoc call the engine makes.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LoroDoc } from 'loro-crdt'
import { LORO_FAULT_LIMIT, noteLoroError, PageDoc, resetLoroFaults } from '@slate/core'
import { DAMAGED_DOC_MESSAGE, RESTART_MESSAGE, RESTORED_MESSAGE, SyncEngine, unverifiedMessage } from '../src/engine'
import { snapshotPath } from '../src/paths'
import { memoryDrive, type MemoryDrive } from './memoryDrive'
import { addTextBox, appendText, boxText, editPage, memoryLocal, type MemoryLocal } from './memoryLocal'

const PAGE = 'page:11111111-1111-4111-8111-111111111111'
const OTHER = 'page:22222222-2222-4222-8222-222222222222'

function device(remote: MemoryDrive, id: string) {
  const local = memoryLocal({ canReplace: false })
  return { local, engine: new SyncEngine({ local, remote, deviceId: id, deviceName: id }) }
}
const text = (local: MemoryLocal, docId: string, boxId: string) => boxText(new PageDoc(local.doc(docId)), boxId)

/** Two devices in step on two pages, one box on each. */
async function pair() {
  const remote = memoryDrive()
  const a = device(remote, 'A')
  const b = device(remote, 'B')
  const box = editPage(a.local, PAGE, (p) => addTextBox(p, 'page'))
  const other = editPage(a.local, OTHER, (p) => addTextBox(p, 'other'))
  await a.engine.syncOnce()
  await b.engine.syncOnce()
  await a.engine.syncOnce()
  return { remote, a, b, box, other }
}

/** A page with a box at x 666 reads as damaged, whoever asks. */
function markerIsUnreadable(): void {
  const listBoxes = PageDoc.prototype.listBoxes
  vi.spyOn(PageDoc.prototype, 'listBoxes').mockImplementation(function (this: PageDoc) {
    const boxes = listBoxes.call(this)
    if (boxes.some((b) => b.x === 666)) throw new Error('unreadable')
    return boxes
  })
}

afterEach(() => {
  vi.restoreAllMocks()
  resetLoroFaults()
})

describe('a doc that cannot be fully handled', () => {
  it('goes on merging when its last synced state cannot be rebuilt, says so once, and puts back a box edited here and deleted elsewhere', async () => {
    const { a, b, box, other } = await pair()
    // A doc whose comparison failed is not used again: importing into it would fail as well.
    const broken = new Set<LoroDoc>()
    vi.spyOn(LoroDoc.prototype, 'forkAt').mockImplementation(function (this: LoroDoc) {
      broken.add(this)
      throw new Error('no fork')
    })
    const importOne = LoroDoc.prototype.import
    vi.spyOn(LoroDoc.prototype, 'import').mockImplementation(function (this: LoroDoc, bytes) {
      if (broken.has(this)) throw new Error('used after it broke')
      return importOne.call(this, bytes)
    })
    for (const word of [' one', ' two']) {
      editPage(b.local, PAGE, (p) => appendText(p, box, word))
      editPage(b.local, OTHER, (p) => appendText(p, other, word))
      await b.engine.syncOnce()
      expect(await a.engine.syncOnce()).toMatchObject({ status: 'idle-synced', pulled: 2, conflicts: 0 })
    }
    expect([text(a.local, PAGE, box), text(a.local, OTHER, other)]).toEqual(['page one two', 'other one two'])
    // Once for each of the two docs, not once a sync.
    expect(a.local.notes).toEqual([DAMAGED_DOC_MESSAGE, DAMAGED_DOC_MESSAGE])

    editPage(b.local, PAGE, (p) => p.deleteBox(box))
    await b.engine.syncOnce()
    // Typed while A's sync is between its push and its pull, so it is not pushed yet.
    editPage(a.local, PAGE, (p) => appendText(p, box, ' mine'))
    expect((await a.engine.syncOnce()).status).toBe('idle-synced')
    expect(a.local.notes.at(-1)).toBe(RESTORED_MESSAGE)
    const page = new PageDoc(a.local.doc(PAGE))
    expect(page.listBoxes().map((x) => boxText(page, x.id))).toEqual(['page one two mine'])
  })

  it('still puts back a box edited here and deleted elsewhere when the conflicts of that page cannot be listed', async () => {
    const { a, b, box } = await pair()
    const second = editPage(b.local, PAGE, (p) => addTextBox(p, 'second'))
    await b.engine.syncOnce()
    await a.engine.syncOnce()
    editPage(b.local, PAGE, (p) => {
      p.deleteBox(box)
      appendText(p, second, ' theirs')
    })
    await b.engine.syncOnce()
    editPage(a.local, PAGE, (p) => {
      appendText(p, box, ' mine')
      appendText(p, second, ' mine')
    })
    // The pull asks for the last synced state once to find what was edited here, and once more for "theirs".
    const forkAt = LoroDoc.prototype.forkAt
    let calls = 0
    vi.spyOn(LoroDoc.prototype, 'forkAt').mockImplementation(function (this: LoroDoc, at) {
      if (++calls === 2) throw new Error('no fork')
      return forkAt.call(this, at)
    })
    expect(await a.engine.syncOnce()).toMatchObject({ status: 'idle-synced', conflicts: 0 })
    expect(calls).toBe(2)
    expect(a.local.notes).toEqual([DAMAGED_DOC_MESSAGE, RESTORED_MESSAGE])
    const page = new PageDoc(a.local.doc(PAGE))
    expect(page.listBoxes().map((x) => boxText(page, x.id)).sort()[0]).toBe('page mine')
  })

  it('skips a file that would leave a readable page unreadable, keeps the page, and pushes what was typed during that pull', async () => {
    const { remote, a, b, box, other } = await pair()
    const c = device(remote, 'C')
    await c.engine.syncOnce()
    editPage(c.local, PAGE, (p) => addTextBox(p, 'spoils it', { x: 666, y: 0 }))
    await c.engine.syncOnce()
    const rows = a.local.docs.get(PAGE)!.length
    markerIsUnreadable()
    // The user types on A while the file is on its way.
    const download = remote.download.bind(remote)
    remote.download = async (path, signal) => {
      remote.download = download
      editPage(a.local, PAGE, (p) => appendText(p, box, ' typed'))
      return download(path, signal)
    }
    editPage(c.local, OTHER, (p) => appendText(p, other, ' on'))
    await c.engine.syncOnce()
    expect((await a.engine.syncOnce()).status).toBe('idle-synced')
    expect(a.local.notes).toEqual([unverifiedMessage(1)])
    expect(a.local.docs.get(PAGE)).toHaveLength(rows + 1)
    expect([text(a.local, PAGE, box), text(a.local, OTHER, other)]).toEqual(['page typed', 'other on'])
    expect((await a.engine.syncOnce()).pushed).toBe(1)
    expect((await b.engine.syncOnce()).status).toBe('idle-synced')
    expect(text(b.local, PAGE, box)).toBe('page typed')
  })

  it('refuses no file for a page that was unreadable before it', async () => {
    const { a, b, box } = await pair()
    editPage(a.local, PAGE, (p) => addTextBox(p, 'spoils it', { x: 666, y: 0 }))
    await a.engine.syncOnce()
    editPage(b.local, PAGE, (p) => appendText(p, box, ' more'))
    // B pushes before it pulls A's box, so its page is sound.
    await b.engine.syncOnce()
    markerIsUnreadable()
    expect(await a.engine.syncOnce()).toMatchObject({ status: 'idle-synced', pulled: 1 })
    expect(text(a.local, PAGE, box)).toBe('page more')
  })

  it('does not take in a snapshot the page would not load with', async () => {
    const { remote, a, b, box, other } = await pair()
    const doc = b.local.doc(PAGE)
    appendText(new PageDoc(doc), box, ' new')
    await remote.upload(snapshotPath(PAGE, 'C', 1), doc.export({ mode: 'snapshot' }))
    editPage(b.local, OTHER, (p) => appendText(p, other, ' on'))
    await b.engine.syncOnce()
    const importBatch = LoroDoc.prototype.importBatch
    const spy = vi.spyOn(LoroDoc.prototype, 'importBatch').mockImplementation(function (this: LoroDoc, parts) {
      if (parts.length > 1 && parts.some((x) => x[21] === 3)) throw new Error('does not load')
      return importBatch.call(this, parts)
    })
    expect((await a.engine.syncOnce()).status).toBe('idle-synced')
    expect(spy).toHaveBeenCalled()
    expect(a.local.notes).toEqual([unverifiedMessage(1)])
    expect([text(a.local, PAGE, box), text(a.local, OTHER, other)]).toEqual(['page', 'other on'])
  })

  it('goes on with a sound copy of the page after an import that failed half-way', async () => {
    const { remote, a, b, box } = await pair()
    const known = new Set(remote.files.keys())
    for (const word of [' one', ' two']) {
      editPage(b.local, PAGE, (p) => appendText(p, box, word))
      await b.engine.syncOnce()
    }
    const first = remote.files.get([...remote.files.keys()].find((path) => !known.has(path))!)!
    const real = LoroDoc.prototype.import
    let broken: LoroDoc | undefined
    vi.spyOn(LoroDoc.prototype, 'import').mockImplementation(function (this: LoroDoc, bytes) {
      if (this === broken) throw new Error('used after it broke')
      if (broken || Buffer.compare(bytes, first) !== 0) return real.call(this, bytes)
      broken = this
      throw new Error('failed half-way')
    })
    expect(await a.engine.syncOnce()).toMatchObject({ status: 'idle-synced', pulled: 1 })
    expect(a.local.notes).toEqual([unverifiedMessage(1)])
    expect(text(a.local, PAGE, box)).toBe('page')
  })

  it('syncs the other docs when the stored rows of one do not load, and keeps what arrives for it', async () => {
    const { a, b, box, other } = await pair()
    a.local.docs.get(PAGE)!.push(new Uint8Array([1, 2, 3]))
    editPage(a.local, OTHER, (p) => appendText(p, other, ' mine'))
    a.local.appendLocal(PAGE, new Uint8Array([4]))
    editPage(b.local, PAGE, (p) => appendText(p, box, ' more'))
    await b.engine.syncOnce()
    const rows = a.local.docs.get(PAGE)!.length
    for (let i = 0; i < 2; i++) expect((await a.engine.syncOnce()).status).toBe('idle-synced')
    expect(a.local.docs.get(PAGE)).toHaveLength(rows + 1)
    expect(a.local.notes).toEqual([DAMAGED_DOC_MESSAGE])
    await b.engine.syncOnce()
    expect(text(b.local, OTHER, other)).toBe('other mine')
  })

  it('sends the edits of a doc that did not load once a later run can load it', async () => {
    const { remote, a, b, box } = await pair()
    editPage(a.local, PAGE, (p) => appendText(p, box, ' mine'))
    const rows = a.local.docs.get(PAGE)!
    a.local.docs.set(PAGE, [...rows, new Uint8Array([1, 2, 3])])
    // A device too old for erased pages: this page does not wait for it, and no notice says so.
    await remote.upload('devices/old.json', new TextEncoder().encode(JSON.stringify({ name: 'Old', appVersion: '0.7.0' })))
    expect(await a.engine.syncOnce()).toMatchObject({ status: 'idle-synced', pushed: 0 })
    expect(a.local.notes).toEqual([DAMAGED_DOC_MESSAGE])
    a.local.docs.set(PAGE, rows)
    const restarted = new SyncEngine({ local: a.local, remote, deviceId: 'A', deviceName: 'A' })
    expect(await restarted.syncOnce()).toMatchObject({ status: 'idle-synced', pushed: 1 })
    await b.engine.syncOnce()
    expect(text(b.local, PAGE, box)).toBe('page mine')
  })

  it('stops as an error, with nothing stored, skipped or passed over, once Loro itself keeps failing', async () => {
    const { remote, a, b, box, other } = await pair()
    for (let i = 0; i < LORO_FAULT_LIMIT + 5; i++) {
      editPage(b.local, i % 2 ? PAGE : OTHER, (p) => appendText(p, i % 2 ? box : other, '.'))
      await b.engine.syncOnce()
    }
    const rows = [...a.local.docs].map(([id, parts]) => [id, parts.length])
    const cursor = await a.local.getMeta('deltaCursor')
    const failure = Object.assign(new Error('unreachable'), { name: 'RuntimeError' })
    for (let i = 0; i < LORO_FAULT_LIMIT - 1; i++) noteLoroError(failure)
    const seen = vi.spyOn(a.local, 'markSeen')
    const importBatch = vi.spyOn(LoroDoc.prototype, 'importBatch').mockImplementation(() => {
      throw failure
    })
    for (let i = 0; i < 2; i++) expect(await a.engine.syncOnce()).toMatchObject({ status: 'error', message: RESTART_MESSAGE, pulled: 0 })
    expect(importBatch).toHaveBeenCalledTimes(1)
    expect(seen).not.toHaveBeenCalled()
    expect([...a.local.docs].map(([id, parts]) => [id, parts.length])).toEqual(rows)
    expect(await a.local.getMeta('deltaCursor')).toBe(cursor)
    expect(a.local.notes).toEqual([])

    vi.restoreAllMocks()
    resetLoroFaults()
    const restarted = new SyncEngine({ local: a.local, remote, deviceId: 'A', deviceName: 'A' })
    expect((await restarted.syncOnce()).status).toBe('idle-synced')
    expect([text(a.local, PAGE, box), text(a.local, OTHER, other)]).toEqual([text(b.local, PAGE, box), text(b.local, OTHER, other)])
  })
})
