// A pull that ends partway has stored some of the other devices' files. What those files conflicted with here is not
// lost with it: the next sync that finishes puts boxes back and lists conflicts as if nothing had happened.
import { describe, expect, it } from 'vitest'
import { PageDoc } from '@slate/core'
import { RESTORED_MESSAGE, SyncEngine } from '../src/engine'
import { OfflineError } from '../src/types'
import { memoryDrive, type MemoryDrive } from './memoryDrive'
import { addTextBox, appendText, boxText, editPage, memoryLocal, type MemoryLocal } from './memoryLocal'

const PAGE = 'page:11111111-1111-4111-8111-111111111111'
const OTHER = 'page:22222222-2222-4222-8222-222222222222'

const sync = (remote: MemoryDrive, local: MemoryLocal, id: string) => new SyncEngine({ local, remote, deviceId: id, deviceName: id }).syncOnce()
const texts = (local: MemoryLocal, docId = PAGE) => {
  const page = new PageDoc(local.doc(docId))
  return page.listBoxes().map((b) => boxText(page, b.id)).sort()
}

/** Devices A, B and C in step on a page with two boxes. */
async function world() {
  const remote = memoryDrive()
  const [a, b, c] = [memoryLocal({ canReplace: false }), memoryLocal({ canReplace: false }), memoryLocal({ canReplace: false })]
  const one = editPage(a, PAGE, (p) => addTextBox(p, 'one'))
  const two = editPage(a, PAGE, (p) => addTextBox(p, 'two'))
  for (const [local, id] of [[a, 'A'], [b, 'B'], [c, 'C'], [a, 'A']] as const) await sync(remote, local, id)
  return { remote, a, b, c, one, two }
}

/** A's next sync, cut off once `files` files have been stored. */
async function cutAfter(remote: MemoryDrive, a: MemoryLocal, files: number) {
  const download = remote.download
  let n = 0
  remote.download = (path, signal) => (n++ < files ? download(path, signal) : Promise.reject(new OfflineError()))
  const report = await sync(remote, a, 'A')
  remote.download = download
  expect(report).toMatchObject({ status: 'offline', pulled: files })
}

/** Something for the pull to be cut off at. */
async function anotherFile(remote: MemoryDrive, c: MemoryLocal) {
  editPage(c, OTHER, (p) => addTextBox(p, 'elsewhere'))
  await sync(remote, c, 'C')
}

describe('a pull cut off partway', () => {
  it('puts back a box edited here that a stored file deleted, once', async () => {
    const { remote, a, b, c, one } = await world()
    editPage(b, PAGE, (p) => p.deleteBox(one))
    await sync(remote, b, 'B')
    await anotherFile(remote, c)
    editPage(a, PAGE, (p) => appendText(p, one, ' mine'))
    await cutAfter(remote, a, 1)
    expect(await sync(remote, a, 'A')).toMatchObject({ status: 'idle-synced' })
    expect(texts(a)).toEqual(['one mine', 'two'])
    await sync(remote, a, 'A')
    expect(texts(a)).toEqual(['one mine', 'two'])
    expect(a.notes).toEqual([RESTORED_MESSAGE])
    await sync(remote, b, 'B')
    expect(texts(b)).toEqual(['one mine', 'two'])
  })

  it('puts the box back when the pull is cut off twice, and what was typed in between stays', async () => {
    const { remote, a, b, c, one, two } = await world()
    editPage(b, PAGE, (p) => p.deleteBox(one))
    await sync(remote, b, 'B')
    await anotherFile(remote, c)
    editPage(a, PAGE, (p) => appendText(p, one, ' mine'))
    await cutAfter(remote, a, 1)
    editPage(a, PAGE, (p) => appendText(p, two, ' later'))
    await cutAfter(remote, a, 0)
    await sync(remote, a, 'A')
    expect(texts(a)).toEqual(['one mine', 'two later'])
    expect(a.notes).toEqual([RESTORED_MESSAGE])
  })

  it('lists the conflict of a stored file with each side as it was, once', async () => {
    const { remote, a, b, c, one } = await world()
    editPage(b, PAGE, (p) => appendText(p, one, ' theirs'))
    await sync(remote, b, 'B')
    await anotherFile(remote, c)
    editPage(a, PAGE, (p) => appendText(p, one, ' mine'))
    await cutAfter(remote, a, 1)
    expect(a.conflicts).toEqual([])
    expect(await sync(remote, a, 'A')).toMatchObject({ status: 'idle-synced', conflicts: 1 })
    await sync(remote, a, 'A')
    expect(a.conflicts).toHaveLength(1)
    expect(a.conflicts[0]).toMatchObject({ pageId: PAGE, boxId: one, device: 'B', mine: 'one mine', theirs: 'one theirs' })
    expect(a.conflicts[0]!.merged).toContain('mine')
    expect(a.conflicts[0]!.merged).toContain('theirs')
  })

  it('does not take what other devices wrote for an edit made here', async () => {
    const { remote, a, b, c, one, two } = await world()
    editPage(b, PAGE, (p) => appendText(p, one, ' from B'))
    await sync(remote, b, 'B')
    await anotherFile(remote, c)
    await cutAfter(remote, a, 1)
    expect(texts(a)).toEqual(['one from B', 'two'])
    // B goes on: neither the edit of one box nor the deletion of the other has anything to do with A.
    editPage(b, PAGE, (p) => appendText(p, one, ' again'))
    editPage(b, PAGE, (p) => p.deleteBox(two))
    await sync(remote, b, 'B')
    editPage(b, PAGE, (p) => p.deleteBox(one))
    await sync(remote, b, 'B')
    expect(await sync(remote, a, 'A')).toMatchObject({ status: 'idle-synced', conflicts: 0 })
    expect(texts(a)).toEqual([])
    expect(a.notes).toEqual([])
  })

  it.each(['with', 'without'])('leaves a page deleted here in the meantime deleted, %s its record of the pull', async (record) => {
    const { remote, a, b, c, one } = await world()
    editPage(b, PAGE, (p) => p.deleteBox(one))
    await sync(remote, b, 'B')
    await anotherFile(remote, c)
    editPage(a, PAGE, (p) => appendText(p, one, ' mine'))
    await cutAfter(remote, a, 1)
    a.docs.delete(PAGE)
    if (record === 'without') await a.setMeta(`unsettled:${PAGE}`, 'null')
    expect(await sync(remote, a, 'A')).toMatchObject({ status: 'idle-synced' })
    expect(a.docs.has(PAGE)).toBe(false)
    expect(a.notes).toEqual([])
  })

  it('puts the box back and lists the conflict, once each, when the device stops at any single write', async () => {
    let writes = Infinity
    for (let stopAt = 0; stopAt < writes; stopAt++) {
      const { remote, a, b, one, two } = await world()
      editPage(b, PAGE, (p) => (p.deleteBox(one), appendText(p, two, ' theirs')))
      await sync(remote, b, 'B')
      editPage(a, PAGE, (p) => (appendText(p, one, ' mine'), appendText(p, two, ' mine')))
      let n = 0
      const stopping = { ...a }
      for (const name of ['appendRemote', 'setMeta', 'setBytesMeta', 'markSeen', 'addConflict'] as const) {
        const write = a[name].bind(a) as (...args: unknown[]) => Promise<void>
        Object.assign(stopping, { [name]: async (...args: unknown[]) => {
          if (n++ >= stopAt) throw new Error('stopped')
          await write(...args)
        } })
      }
      const report = await sync(remote, stopping, 'A')
      if (report.status === 'idle-synced') writes = stopAt
      await sync(remote, a, 'A')
      await sync(remote, a, 'A')
      const at = `stopped at write ${stopAt}`
      expect(texts(a).filter((t) => !t?.startsWith('two')), at).toEqual(['one mine'])
      expect(texts(a), at).toHaveLength(2)
      expect(a.conflicts.map((c) => c.boxId), at).toEqual([two])
    }
    expect(writes).toBeGreaterThan(8)
  })
})
