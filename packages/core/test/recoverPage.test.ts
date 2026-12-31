// What can still be read of a page that does not open. A damaged row is random bytes; a box Loro loads but cannot read
// is stubbed at the PageDoc call that fails.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LoroDoc, LoroList, LoroMap, LoroText } from 'loro-crdt'
import { agentBoxes } from '../src/agentView'
import { importParts } from '../src/importParts'
import { resetLoroFaults } from '../src/loroFaults'
import { PageDoc } from '../src/page'
import { toPlainText, type PMJSON } from '../src/plaintext'
import { NOT_IN_LATEST, recoverPage, WITHOUT_CHANGE } from '../src/recoverPage'

const para = (text: string): PMJSON => ({ type: 'paragraph', content: [{ type: 'text', text }] })
const NOISE = Uint8Array.from({ length: 60 }, (_, i) => (i * 37 + 11) % 256)

/** A page as its rows, one per edit. */
function page() {
  const p = new PageDoc()
  const rows: Uint8Array[] = []
  p.doc.subscribeLocalUpdates((u) => rows.push(u))
  return { p, rows, add: (text: string, over = {}) => p.addBox({ x: 10, y: 10, width: 300, content: [para(text)], ...over }) }
}
/** Types at the end of a box's first paragraph. */
function type(p: PageDoc, id: string, text: string): void {
  const para = (p.contentMap(id)!.get('children') as LoroList).get(0) as LoroMap
  const line = (para.get('children') as LoroList).get(0) as LoroText
  line.insert(line.length, text)
  p.doc.commit()
}
/** Another device's copy of the page, and what it adds to it. */
function device(rows: Uint8Array[], edit: (p: PageDoc) => void): Uint8Array {
  const doc = new LoroDoc()
  importParts(doc, rows)
  const from = doc.version()
  edit(new PageDoc(doc))
  return doc.export({ mode: 'update', from })
}
const open = (bytes: Uint8Array | null) => {
  const doc = new LoroDoc()
  importParts(doc, [bytes!])
  return new PageDoc(doc)
}
const texts = (bytes: Uint8Array | null) => {
  const p = open(bytes)
  return p.stackOrder().map((id) => toPlainText(p.boxContent(id)!.content!))
}

/** Any box whose text holds `BROKEN` cannot be read. */
function brokenBoxes(): void {
  const read = PageDoc.prototype.boxContent
  vi.spyOn(PageDoc.prototype, 'boxContent').mockImplementation(function (this: PageDoc, id) {
    const content = read.call(this, id)
    if (JSON.stringify(content).includes('BROKEN')) throw new Error('unreadable')
    return content
  })
}

afterEach(() => {
  vi.restoreAllMocks()
  resetLoroFaults()
})

describe('recoverPage', () => {
  it('says that a page which reads is not damaged, and makes no copy of it', () => {
    const { rows, add } = page()
    add('fine')
    expect(recoverPage(rows)).toEqual({ damaged: false, page: null, unreadable: 0, leftOut: 0, twice: 0, gaveUp: false })
  })

  it('reads everything around rows that cannot be loaded, wherever they are, and says how many were left out', () => {
    const { rows, add } = page()
    for (let i = 0; i < 20; i++) add(`box ${i}`)
    const stored = [...rows.slice(0, 7), NOISE, ...rows.slice(7), NOISE]
    const before = stored.map((r) => r.slice())
    const got = recoverPage(stored)
    expect(got).toMatchObject({ damaged: true, unreadable: 0, leftOut: 2, twice: 0, gaveUp: false })
    expect(texts(got.page)).toEqual(Array.from({ length: 20 }, (_, i) => `box ${i}`))
    expect(stored).toEqual(before)
  })

  it('keeps where a box is, its size and the stacking order', () => {
    const { p, rows, add } = page()
    const one = add('one', { x: 40, y: 70, width: 222 })
    add('two')
    p.updateBox(one, { height: 90 })
    p.bringToFront(one)
    const got = open(recoverPage([...rows, NOISE]).page)
    const boxes = got.stackOrder().map((id) => got.getBox(id)!)
    expect(boxes[1]).toMatchObject({ x: 40, y: 70, width: 222, height: 90 })
    expect(got.needsLayout()).toBe(false)
  })

  it('gives a box broken by a change as it was before it, and the other boxes with their later edits, saying where the two differ', () => {
    const { p, rows, add } = page()
    const broken = add('one')
    const other = add('two')
    type(p, broken, ' BROKEN')
    type(p, other, ', later')
    brokenBoxes()
    // Left out: the change, and what the same device wrote after it is there but waits for it.
    const got = recoverPage(rows)
    expect(got).toMatchObject({ damaged: true, unreadable: 0, twice: 1, gaveUp: false })
    expect(got.leftOut).toBe(1)
    expect(texts(got.page)).toEqual(['two, later', 'one', `${WITHOUT_CHANGE}\ntwo`])
    expect(open(got.page).needsLayout()).toBe(true)
  })

  it('counts a box that neither way can read, and still gives the rest', () => {
    const { p, add } = page()
    add('one')
    add('BROKEN')
    add('three')
    brokenBoxes()
    // Compacted since: one row holds it all, so there is nothing to leave out.
    const got = recoverPage([p.doc.export({ mode: 'snapshot' })])
    expect(got).toMatchObject({ damaged: true, unreadable: 1, leftOut: 1, twice: 0 })
    expect(texts(got.page)).toEqual(['one', 'three'])
  })

  it('does not take a box whose content was replaced by something else for an empty one', () => {
    const { p, rows, add } = page()
    const one = add('one')
    add('two')
    const box = p.doc.getMap('boxes').get(one) as LoroMap
    box.set('content', 3)
    p.doc.commit()
    expect(recoverPage([p.doc.export({ mode: 'snapshot' })])).toMatchObject({ damaged: true, unreadable: 1 })
    const got = recoverPage(rows)
    expect(got).toMatchObject({ damaged: true, unreadable: 0, leftOut: 1 })
    expect(texts(got.page).sort()).toEqual(['one', 'two'])
  })

  it('keeps an empty box empty', () => {
    const { p, add } = page()
    p.addBox({ x: 0, y: 0, width: 200 })
    add('two')
    expect(recoverPage([p.doc.export({ mode: 'snapshot' }), NOISE])).toMatchObject({ unreadable: 0, leftOut: 1 })
  })

  it('gives back a box that a change built on the damaged one removed, and says so', () => {
    const { rows, add } = page()
    const gone = add('gone')
    const damaged = device(rows, (q) => q.addBox({ x: 0, y: 0, width: 200, content: [para('BROKEN')] }))
    const removal = device([...rows, damaged], (q) => q.deleteBox(gone))
    brokenBoxes()
    const got = recoverPage([...rows, damaged, removal])
    expect(got).toMatchObject({ unreadable: 1, leftOut: 1, twice: 0 })
    expect(texts(got.page)).toEqual([`${NOT_IN_LATEST}\ngone`])
  })

  describe('gives agents no text of any box', () => {
    const shared = (bytes: Uint8Array | null) => agentBoxes(open(bytes)).filter((b) => !b.private)
    /** 'secret' is marked private after a change that breaks another box, then goes on as `then` says. */
    const cases: Array<[string, (p: PageDoc, id: string) => void]> = [
      ['marked private and typed into since', (p, id) => type(p, id, ', more')],
      ['marked private and broken since', (p, id) => type(p, id, ' BROKEN')],
      ['marked private and deleted since', (p, id) => p.deleteBox(id)],
    ]
    it.each(cases)('%s', (_, then) => {
      const { p, rows, add } = page()
      const other = add('one')
      const secret = add('secret')
      type(p, other, ' BROKEN')
      p.updateBox(secret, { private: true })
      then(p, secret)
      brokenBoxes()
      const got = recoverPage(rows)
      expect(texts(got.page).join()).toContain('secret')
      expect(shared(got.page)).toEqual([])
    })

    it('when the change that marked it private waits for one that cannot be read', () => {
      const { p, rows, add } = page()
      const secret = add('secret')
      type(p, secret, ' text')
      p.updateBox(secret, { private: true })
      const got = recoverPage([rows[0]!, NOISE, ...rows.slice(2)])
      expect(texts(got.page).join()).toContain('secret')
      expect(shared(got.page)).toEqual([])
    })
  })

  it('leaves out a box nested too deep to be drawn, and gives the others', () => {
    const { rows, add } = page()
    add('good')
    let deep = para('deep')
    for (let i = 0; i < 300; i++) deep = { type: 'blockquote', content: [deep] }
    add('x', { content: [deep] })
    // With nothing else wrong, too: such a page does not open either.
    for (const stored of [rows, [...rows, NOISE]]) {
      const got = recoverPage(stored)
      expect(got).toMatchObject({ damaged: true, unreadable: 1 })
      expect(texts(got.page)).toEqual(['good'])
    }
  })

  it('gives the other boxes of a row that holds an unreadable one, when another row cannot be loaded', () => {
    const { p, add } = page()
    add('one')
    add('BROKEN')
    brokenBoxes()
    const got = recoverPage([NOISE, p.doc.export({ mode: 'snapshot' })])
    expect(got).toMatchObject({ damaged: true, unreadable: 1 })
    expect(texts(got.page)).toEqual(['one'])
  })

  it('gives a change that broke many boxes up for the text before it, also when another row cannot be loaded', () => {
    const { p, rows, add } = page()
    const many = Array.from({ length: 38 }, (_, i) => add(`many ${i}`))
    for (let i = 0; i < 5; i++) add(`good ${i}`)
    const before = p.doc.oplogVersion()
    const count = rows.length
    for (const id of many) type(p, id, ' BROKEN')
    rows.splice(count, rows.length, p.doc.export({ mode: 'update', from: before }))
    brokenBoxes()
    const got = texts(recoverPage([...rows, NOISE]).page)
    for (const id of [...many.keys()].map((i) => `many ${i}`)) expect(got).toContain(id)
    expect(got.filter((t) => t.startsWith('good'))).toHaveLength(5)
  })

  it('gives no page when nothing can be read', () => {
    expect(recoverPage([NOISE])).toEqual({ damaged: true, page: null, unreadable: 0, leftOut: 1, twice: 0, gaveUp: false })
  })

  it('stops after a number of failed reads, and says so', () => {
    const { rows, add } = page()
    add('one')
    const got = recoverPage([...rows, ...Array.from({ length: 200 }, () => NOISE)], 12)
    expect(got.gaveUp).toBe(true)
    expect(texts(got.page)).toEqual(['one'])
  })
})
