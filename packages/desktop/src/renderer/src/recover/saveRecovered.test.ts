import { describe, expect, it } from 'vitest'
import { importParts, NotebookDoc, PageDoc } from '@slate/core'
import { LoroDoc } from 'loro-crdt'
import { findCopy, saveRecovered } from './saveRecovered'

function world() {
  const nb = NotebookDoc.create('N')
  const section = nb.addSection('S')
  const page = nb.addPage(section, 'Plan')
  nb.addPage(section, 'After')
  const rows = new Map<string, Uint8Array[]>()
  const docs = {
    append: async (docId: string, update: Uint8Array) => void rows.set(docId, [...(rows.get(docId) ?? []), update]),
    remove: async (docId: string) => void rows.delete(docId),
  }
  const read = new PageDoc()
  read.addBox({ x: 1, y: 2, width: 300, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'kept' }] }] })
  return { nb, section, page, rows, docs, bytes: read.doc.export({ mode: 'snapshot' }) }
}
const titles = (nb: NotebookDoc) => nb.items()[0]!.children.map((p) => p.title)

describe('saving what was read of a page', () => {
  it('makes one new page after the one it came from, however often it is pressed, and writes nothing to that one', async () => {
    const { nb, page, rows, docs, bytes } = world()
    const [a, b] = await Promise.all([saveRecovered(nb, page.pageId, bytes, docs), saveRecovered(nb, page.pageId, bytes, docs)])
    expect(a).toEqual(b)
    expect(titles(nb)).toEqual(['Plan', 'Plan (recovered)', 'After'])
    expect([...rows.keys()]).toEqual([`page:${nb.get(a.id)!.pageId}`])
    expect(rows.has(`page:${page.pageId}`)).toBe(false)
    expect(findCopy(nb, page.pageId)).toEqual(a)
  })

  it('stores the page before the notebook lists it, and lists nothing when it cannot be stored', async () => {
    const { nb, page, docs, bytes } = world()
    const seen: string[][] = []
    await saveRecovered(nb, page.pageId, bytes, { ...docs, append: async () => void seen.push(titles(nb)) })
    expect(seen).toEqual([['Plan', 'After']])
    const other = world()
    await expect(saveRecovered(other.nb, other.page.pageId, bytes, { ...docs, append: () => Promise.reject(new Error('full')) })).rejects.toThrow('full')
    expect(titles(other.nb)).toEqual(['Plan', 'After'])
    // Not remembered as done.
    await saveRecovered(other.nb, other.page.pageId, bytes, docs)
    expect(titles(other.nb)).toContain('Plan (recovered)')
  })

  it('two devices that both save it get two whole pages, which stay apart once synced', async () => {
    const one = world()
    const theirs = new LoroDoc()
    importParts(theirs, [one.nb.doc.export({ mode: 'snapshot' })])
    const nb2 = new NotebookDoc(theirs)
    const a = await saveRecovered(one.nb, one.page.pageId, one.bytes, one.docs)
    const b = await saveRecovered(nb2, one.page.pageId, one.bytes, one.docs)
    one.nb.doc.import(nb2.doc.export({ mode: 'snapshot' }))
    expect(titles(one.nb).filter((t) => t === 'Plan (recovered)')).toHaveLength(2)
    const ids = [a, b].map((c) => one.nb.get(c.id)!.pageId!)
    expect(new Set(ids).size).toBe(2)
    for (const id of ids) expect(PageDoc.fromUpdates(one.rows.get(`page:${id}`)!).listBoxes()).toHaveLength(1)
  })

  it('gives agents no more than they had on the page itself', async () => {
    const { nb, section, page, docs, bytes } = world()
    nb.setAccess(section, 'readwrite')
    nb.setAccess(page.id, 'read')
    const { id } = await saveRecovered(nb, page.pageId, bytes, docs)
    expect(nb.effectiveAccess(id)).toBe('read')
  })

  it('leaves nothing behind when the page is deleted while its copy is being stored', async () => {
    const { nb, page, rows, docs, bytes } = world()
    const save = saveRecovered(nb, page.pageId, bytes, { ...docs, append: async (id, u) => (nb.delete(page.id), docs.append(id, u)) })
    await expect(save).rejects.toThrow('removed meanwhile')
    expect(rows.size).toBe(0)
    expect(titles(nb)).toEqual(['After'])
  })
})
