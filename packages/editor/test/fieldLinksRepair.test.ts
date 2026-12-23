import { describe, expect, it } from 'vitest'
import { PageDoc, repairFieldLinks, type PMJSON } from '@slate/core'
import { pageDocId, PageSession, type DocPersistence } from '../src/PageSession'

const FIELD = '\uFDDFHYPERLINK "https://example.com/a"'
const link = (href: string) => [{ type: 'link', attrs: { href } }]
const text = (t: string, marks?: PMJSON['marks']): PMJSON => ({ type: 'text', text: t, ...(marks ? { marks } : {}) })
const para = (...content: PMJSON[]): PMJSON => ({ type: 'paragraph', content })

/** A page as an earlier version imported it, in an in-memory store. */
function stored(blocks: PMJSON[]) {
  const page = PageDoc.fromUpdates([])
  page.addBox({ x: 0, y: 0, width: 300, content: blocks })
  const updates = [page.doc.export({ mode: 'snapshot' })]
  const persistence: DocPersistence = {
    load: (id) => Promise.resolve(id === pageDocId('p') ? updates : []),
    append: (_id, update) => {
      updates.push(update)
      return Promise.resolve()
    },
  }
  return { persistence, updates }
}

async function opened(blocks: PMJSON[]) {
  const store = stored(blocks)
  const session = await PageSession.open('p', store.persistence)
  await session.saves.idle(1000)
  const read = (s: PageSession) => s.page.boxContent(s.getBoxes()[0]!.id)!.content
  return { ...store, session, content: read(session), read }
}

describe('opening a page imported with literal field codes', () => {
  it('turns them into links and stores that, once', async () => {
    const { session, content, persistence, updates, read } = await opened([para(text(`see ${FIELD}the docs`), { type: 'hardBreak' }, text(FIELD))])
    const want = [para(text('see '), text('the docs', link('https://example.com/a')), { type: 'hardBreak' }, text('https://example.com/a', link('https://example.com/a')))]
    expect(content).toEqual(want)
    // Not the user's edit: there is nothing to undo.
    expect(session.undo()).toBe(false)
    session.close()
    const written = updates.length
    const again = await PageSession.open('p', persistence)
    await again.saves.idle(1000)
    expect(read(again)).toEqual(want)
    expect(updates.length).toBe(written)
  })

  it('keeps the text of an unsafe one, unlinked', async () => {
    const { content } = await opened([para(text('\uFDDFHYPERLINK "javascript:alert(1)"click'))])
    expect(content).toEqual([para(text('click'))])
  })

  it('ends the same on two devices that each repair the page before they sync', async () => {
    const blocks = [para(text(`a ${FIELD}the docs`), text(` b ${FIELD}`)), para(text(FIELD), text('bold', [{ type: 'bold' }]))]
    const { updates } = stored(blocks)
    const [a, b] = [PageDoc.fromUpdates(updates), PageDoc.fromUpdates(updates)]
    expect(repairFieldLinks(a, 'sys:field-links')).toBe(true)
    expect(repairFieldLinks(b, 'sys:field-links')).toBe(true)
    const alone = a.boxContent(a.listBoxes()[0]!.id)
    a.doc.import(b.doc.export({ mode: 'snapshot' }))
    b.doc.import(a.doc.export({ mode: 'snapshot' }))
    expect(a.boxContent(a.listBoxes()[0]!.id)).toEqual(alone)
    expect(b.boxContent(b.listBoxes()[0]!.id)).toEqual(alone)
    expect(JSON.stringify(alone)).not.toContain('HYPERLINK')
  })

  it('touches only the exact stored pattern', async () => {
    const blocks = [
      para(text('HYPERLINK "https://example.com" is a field')),
      para(text('\uFDDFHYPERLINK \\l "x"y')),
      { type: 'codeBlock', attrs: { language: 'plaintext' }, content: [text(`${FIELD}x`)] },
    ]
    const { content, updates } = await opened(blocks)
    expect(content).toEqual(blocks)
    expect(updates.length).toBe(1)
  })
})
