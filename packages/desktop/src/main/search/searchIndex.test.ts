import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LORO_FAULT_LIMIT, noteLoroError, resetLoroFaults, NotebookDoc, PageDoc, writeContent, type PMJSON } from '@slate/core'
import type { SearchQuery } from '../../shared/api'
import { COMPACT_IDLE_MS, DocStore } from '../store'
import { SEARCH_INDEX_VERSION, SearchIndex } from './searchIndex'

const dirs: string[] = []
const open: Array<{ close(): void }> = []
function tempDb(): string {
  const dir = mkdtempSync(join(tmpdir(), 'slate-search-'))
  dirs.push(dir)
  return join(dir, 'slate.db')
}
afterEach(() => {
  open.splice(0).forEach((o) => o.close())
  dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true }))
})

const para = (text: string): PMJSON => ({ type: 'paragraph', content: [{ type: 'text', text }] })

/** Writes a page doc with one box per entry; each box holds one paragraph per line. */
function writePage(store: DocStore, pageId: string, boxes: Array<{ lines: string[]; private?: boolean; y?: number }>): PageDoc {
  const page = new PageDoc()
  boxes.forEach((b, i) => {
    const id = page.addBox({ x: 0, y: b.y ?? i * 100, width: 300 })
    writeContent(page.contentMap(id)!, b.lines.map(para), page.doc)
    if (b.private) page.updateBox(id, { private: true })
    page.doc.commit()
  })
  // A fresh doc replaces the page: merged with the old one, both sets of boxes would remain.
  store.remove(`page:${pageId}`)
  store.append(`page:${pageId}`, page.doc.export({ mode: 'snapshot' }))
  return page
}

function setup() {
  const file = tempDb()
  const store = new DocStore(file)
  const nb = NotebookDoc.create('Work')
  const s1 = nb.addSection('One')
  const s2 = nb.addSection('Two')
  const p1 = nb.addPage(s1, 'First')
  const p2 = nb.addPage(s2, 'Second')
  store.append('notebook:nb1', nb.doc.export({ mode: 'snapshot' }))
  writePage(store, p1.pageId, [{ lines: ['alpha beta'] }])
  writePage(store, p2.pageId, [{ lines: ['alpha gamma'] }])
  const index = new SearchIndex(store, { debounceMs: 10_000 })
  open.push(index, store)
  index.ensureBuilt()
  return { file, store, nb, s1, s2, p1, p2, index }
}

const q = (text: string, extra: Partial<SearchQuery> = {}): SearchQuery => ({ text, matchCase: false, wholeWord: false, regex: false, scope: { kind: 'all' }, ...extra })

describe('SearchIndex', () => {
  it('indexes every page and groups matches by page with names and snippets', () => {
    const { index, p1, p2 } = setup()
    const r = index.query(q('alpha'))
    expect(r.total).toBe(2)
    expect(r.truncated).toBe(false)
    expect(r.pages.map((p) => p.pageId).sort()).toEqual([p1.pageId, p2.pageId].sort())
    const first = r.pages.find((p) => p.pageId === p1.pageId)!
    expect(first).toMatchObject({ pageTitle: 'First', sectionName: 'One', notebookName: 'Work' })
    expect(first.matches[0]!.snippet).toBe('alpha beta')
    expect(first.matches[0]!.ranges).toEqual([[0, 5]])
    expect(first.matches[0]!.occurrence).toBe(0)
  })

  it('finds substrings inside words and short queries', () => {
    const { index } = setup()
    expect(index.query(q('lph')).total).toBe(2)
    expect(index.query(q('ga')).total).toBe(1)
  })

  it('re-indexes a page after a debounced change', () => {
    const { index, store, p1 } = setup()
    writePage(store, p1.pageId, [{ lines: ['delta only'] }])
    index.docChanged(`page:${p1.pageId}`)
    // A query flushes the pending re-index, so it never returns stale rows.
    expect(index.query(q('delta')).total).toBe(1)
    expect(index.query(q('beta')).total).toBe(0)
  })

  it('re-indexes an edited page from the new rows only, without rebuilding it from the database', () => {
    const { index, store, p1 } = setup()
    const docId = `page:${p1.pageId}`
    const page = PageDoc.fromUpdates(store.load(docId))
    const [boxId] = page.listBoxes().map((b) => b.id)
    const edit = (lines: string[]) => {
      const from = page.doc.oplogVersion()
      writeContent(page.contentMap(boxId!)!, lines.map(para), page.doc)
      page.doc.commit()
      store.append(docId, page.doc.export({ mode: 'update', from }))
      index.docChanged(docId)
    }
    edit(['first edit'])
    expect(index.query(q('first edit')).total).toBe(1)
    // On the main thread a full rebuild of a long page stalls the key presses it routes.
    const load = vi.spyOn(store, 'load')
    edit(['second edit'])
    expect(index.query(q('second edit')).total).toBe(1)
    expect(index.query(q('first edit')).total).toBe(0)
    expect(load).not.toHaveBeenCalledWith(docId)
  })

  it('stays right when a compaction folds rows it has not read into the snapshot', () => {
    vi.useFakeTimers()
    try {
      const { index, store, p1 } = setup()
      const docId = `page:${p1.pageId}`
      const page = PageDoc.fromUpdates(store.load(docId))
      const [boxId] = page.listBoxes().map((b) => b.id)
      const edit = (text: string) => {
        const from = page.doc.oplogVersion()
        writeContent(page.contentMap(boxId!)!, [para(text)], page.doc)
        page.doc.commit()
        store.append(docId, page.doc.export({ mode: 'update', from }))
      }
      edit('seen')
      index.docChanged(docId)
      expect(index.query(q('seen')).total).toBe(1)
      for (let i = 0; i < 520; i++) edit(`unseen ${i}`)
      vi.advanceTimersByTime(COMPACT_IDLE_MS)
      expect(store.load(docId).length).toBeLessThan(30)
      index.docChanged(docId)
      expect(index.query(q('unseen 519')).total).toBe(1)
      expect(index.query(q('seen')).total).toBe(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('drops a removed page', () => {
    const { index, store, p1 } = setup()
    store.remove(`page:${p1.pageId}`)
    index.docRemoved(`page:${p1.pageId}`)
    expect(index.query(q('alpha')).total).toBe(1)
  })

  it('filters by notebook and section scope', () => {
    const { index, s1, s2, p2 } = setup()
    expect(index.query(q('alpha', { scope: { kind: 'notebook', id: 'nb1' } })).total).toBe(2)
    expect(index.query(q('alpha', { scope: { kind: 'notebook', id: 'other' } })).total).toBe(0)
    expect(index.query(q('alpha', { scope: { kind: 'section', id: s1 } })).total).toBe(1)
    const r = index.query(q('alpha', { scope: { kind: 'section', id: s2 } }))
    expect(r.pages.map((p) => p.pageId)).toEqual([p2.pageId])
  })

  it('follows a page moved to another section', () => {
    const { index, store, nb, s2, p1 } = setup()
    nb.moveInto(p1.id, s2)
    store.append('notebook:nb1', nb.doc.export({ mode: 'snapshot' }))
    index.docChanged('notebook:nb1')
    expect(index.query(q('alpha', { scope: { kind: 'section', id: s2 } })).total).toBe(2)
  })

  it('matches regex, whole word and case exactly', () => {
    const { index } = setup()
    expect(index.query(q('al.ha (b|g)', { regex: true })).total).toBe(2)
    expect(index.query(q('alph', { wholeWord: true })).total).toBe(0)
    expect(index.query(q('alpha', { wholeWord: true })).total).toBe(2)
    expect(index.query(q('ALPHA', { matchCase: true })).total).toBe(0)
    expect(index.query(q('(', { regex: true })).total).toBe(0)
  })

  it('caps at 500 matches and says it truncated', () => {
    const { index, store, p1 } = setup()
    writePage(store, p1.pageId, [{ lines: Array.from({ length: 300 }, () => 'alpha alpha') }])
    index.docChanged(`page:${p1.pageId}`)
    const r = index.query(q('alpha'))
    expect(r.total).toBe(500)
    expect(r.truncated).toBe(true)
  })

  it('counts occurrences per box in reading order, for the in-page find bar', () => {
    const { index, store, p1 } = setup()
    writePage(store, p1.pageId, [{ lines: ['zeta', 'zeta zeta'], y: 200 }, { lines: ['zeta'], y: 0 }])
    index.docChanged(`page:${p1.pageId}`)
    const [page] = index.query(q('zeta')).pages
    expect(page!.matches.map((m) => m.occurrence)).toEqual([0, 0, 1, 2])
    expect(new Set(page!.matches.slice(1).map((m) => m.boxId)).size).toBe(1)
  })

  it('includes private boxes: the flag only hides them from AI', () => {
    const { index, store, p1 } = setup()
    writePage(store, p1.pageId, [{ lines: ['secret words'], private: true }])
    index.docChanged(`page:${p1.pageId}`)
    expect(index.query(q('secret')).total).toBe(1)
  })

  it('trims snippets to about 40 characters around the match', () => {
    const { index, store, p1 } = setup()
    writePage(store, p1.pageId, [{ lines: [`${'x'.repeat(100)} needle ${'y'.repeat(100)}`] }])
    index.docChanged(`page:${p1.pageId}`)
    const m = index.query(q('needle')).pages[0]!.matches[0]!
    expect(m.snippet.length).toBeLessThan(100)
    expect(m.snippet.slice(m.ranges[0]![0], m.ranges[0]![1])).toBe('needle')
  })

  it('builds once on startup and rebuilds when the index version changes', () => {
    const { file, index } = setup()
    // The build runs in timed slices: on a busy machine setup's leaves pages to do, and a query finishes them.
    index.query(q('alpha'))
    index.close()
    const store = new DocStore(file)
    const again = new SearchIndex(store)
    open.push(again, store)
    expect(again.ensureBuilt()).toBe(false)
    store.setSyncMeta('search.version', new TextEncoder().encode('0'))
    expect(again.ensureBuilt()).toBe(true)
    expect(again.query(q('alpha')).total).toBe(2)
  })

  it('builds in slices that never hold the thread, and a query mid-build still sees every page', () => {
    const store = new DocStore(tempDb())
    const nb = NotebookDoc.create('Work')
    const section = nb.addSection('One')
    const PAGES = 60
    for (let i = 0; i < PAGES; i++) writePage(store, nb.addPage(section, `P${i}`).pageId, [{ lines: [`row ${i}`] }])
    store.append('notebook:nb1', nb.doc.export({ mode: 'snapshot' }))
    // Nothing here waits on real time: the clock moves 5 ms per reading and slices run when pumped.
    let clock = 0
    const queue: Array<() => void> = []
    const index = new SearchIndex(store, { debounceMs: 10_000, sliceMs: 8, now: () => (clock += 5), schedule: (run) => void queue.push(run) })
    open.push(index, store)
    const rows = () => store.searchRows(null, null).length
    expect(index.ensureBuilt()).toBe(true)
    // Sliced, not one long pass: the first slice stopped short and asked for another turn.
    expect(queue.length).toBe(1)
    expect(rows()).toBeLessThan(PAGES)
    const spans: number[] = []
    for (let i = 0; i < 5 && queue.length > 0; i++) {
      const before = clock
      queue.shift()!()
      spans.push(clock - before)
    }
    expect(spans.length).toBe(5)
    // A slice reads the clock between pages and gives the thread back well inside a keystroke.
    expect(Math.max(...spans)).toBeLessThanOrEqual(16)
    const built = rows()
    expect(built).toBeGreaterThan(0)
    expect(built).toBeLessThan(PAGES)
    // The place it reached is on disk, so a restart carries on from it (one row per page here).
    const docs = store.list('page:')
    expect(new TextDecoder().decode(store.getSyncMeta('search.progress')!)).toBe(`${SEARCH_INDEX_VERSION}\n${docs[built - 1]}`)
    // A query arriving mid-build finishes the rest first, so it sees the last page as well as the first.
    expect(index.query(q('row 59')).total).toBe(1)
    expect(index.query(q('row 0')).total).toBe(1)
    expect(rows()).toBe(PAGES)
  })

  it('a page that cannot be read keeps the rows it has, and the build and every other page go on', () => {
    const { store, index, p1, p2 } = setup()
    store.append(`page:${p1.pageId}`, new Uint8Array(40).fill(7), 'remote')
    index.docChanged(`page:${p1.pageId}`)
    expect(index.query(q('alpha')).pages.map((p) => p.pageId).sort()).toEqual([p1.pageId, p2.pageId].sort())
    // From nothing, as after an update of the index: its text cannot be read, the others' can.
    store.clearSearch()
    store.setSyncMeta('search.version', new TextEncoder().encode('0'))
    const again = new SearchIndex(store, { debounceMs: 10_000, schedule: (run) => run() })
    open.push(again)
    expect(again.ensureBuilt()).toBe(true)
    expect(again.query(q('alpha')).pages.map((p) => p.pageId)).toEqual([p2.pageId])
    expect(again.ensureBuilt()).toBe(false)
  })

  it('stops a build once Loro itself has failed too often, and finishes it at the next start', () => {
    const { store, p1, p2 } = setup()
    store.clearSearch()
    store.setSyncMeta('search.version', new TextEncoder().encode('0'))
    const failure = Object.assign(new Error('unreachable'), { name: 'RuntimeError' })
    for (let i = 0; i < LORO_FAULT_LIMIT; i++) noteLoroError(failure)
    try {
      new SearchIndex(store, { schedule: (run) => run() }).ensureBuilt()
    } finally {
      resetLoroFaults()
    }
    const next = new SearchIndex(store, { debounceMs: 10_000, schedule: (run) => run() })
    open.push(next)
    expect(next.ensureBuilt()).toBe(true)
    expect(next.query(q('alpha')).pages.map((p) => p.pageId).sort()).toEqual([p1.pageId, p2.pageId].sort())
  })

  it('a build started just before the notes close (a purge, then a lock or quit) never touches the closed store', () => {
    const file = tempDb()
    const store = new DocStore(file)
    const nb = NotebookDoc.create('Work')
    const section = nb.addSection('One')
    for (let i = 0; i < 24; i++) writePage(store, nb.addPage(section, `P${i}`).pageId, [{ lines: [`row ${i}`] }])
    store.append('notebook:nb1', nb.doc.export({ mode: 'snapshot' }))
    const queue: Array<() => void> = []
    const index = new SearchIndex(store, { debounceMs: 10_000, sliceMs: 0, schedule: (run) => void queue.push(run) })
    expect(index.ensureBuilt()).toBe(true)
    // closeDatabases' order: the index, then the store.
    index.close()
    store.close()
    expect(queue.length).toBeGreaterThan(0)
    for (const slice of queue.splice(0)) expect(slice).not.toThrow()
    expect(queue).toEqual([])
  })

  it('carries an interrupted build on from where it stopped', () => {
    const file = tempDb()
    const store = new DocStore(file)
    const nb = NotebookDoc.create('Work')
    const section = nb.addSection('One')
    for (let i = 0; i < 24; i++) writePage(store, nb.addPage(section, `P${i}`).pageId, [{ lines: [`row ${i}`] }])
    store.append('notebook:nb1', nb.doc.export({ mode: 'snapshot' }))
    const queue: Array<() => void> = []
    const index = new SearchIndex(store, { debounceMs: 10_000, sliceMs: 0, schedule: (run) => void queue.push(run) })
    open.push(index, store)
    index.ensureBuilt()
    queue.shift()!()
    const indexed = store.searchRows(null, null).length
    expect(indexed).toBeGreaterThan(0)
    index.close()
    store.close()
    const again = new DocStore(file)
    const resumed = new SearchIndex(again, { debounceMs: 10_000, sliceMs: 0, schedule: (run) => void queue.push(run) })
    open.push(resumed, again)
    const cleared = vi.spyOn(again, 'clearSearch')
    expect(resumed.ensureBuilt()).toBe(true)
    expect(cleared).not.toHaveBeenCalled()
    expect(resumed.query(q('row 23')).total).toBe(1)
    expect(resumed.query(q('row 0')).total).toBe(1)
  })

  it('refuses a pattern that backtracks exponentially instead of freezing the thread', () => {
    const { index, store, p1 } = setup()
    writePage(store, p1.pageId, [{ lines: [`${'a'.repeat(4999)}!`] }])
    index.docChanged(`page:${p1.pageId}`)
    index.query(q('alpha'))
    const started = Date.now()
    const r = index.query(q('(a+)+$', { regex: true }))
    expect(Date.now() - started).toBeLessThan(300)
    expect(r.total).toBe(0)
    expect(r.truncated).toBe(true)
  })

  it('hands a regex at most 20,000 characters of a row and says it truncated', () => {
    const { index, store, p1 } = setup()
    writePage(store, p1.pageId, [{ lines: [`${'b'.repeat(20_000)}needle` ] }])
    index.docChanged(`page:${p1.pageId}`)
    const r = index.query(q('needle'))
    expect(r.total).toBe(0)
    expect(r.truncated).toBe(true)
  })

  it('stops a scan the trigram index cannot narrow once it runs out of time', () => {
    const { file, index, store, p1 } = setup()
    writePage(store, p1.pageId, [{ lines: Array.from({ length: 20 }, (_, i) => `ab line ${i}`) }])
    index.docChanged(`page:${p1.pageId}`)
    index.query(q('alpha'))
    index.close()
    store.close()
    const slow = new DocStore(file)
    let clock = 0
    const budgeted = new SearchIndex(slow, { debounceMs: 10_000, now: () => (clock += 100) })
    open.push(budgeted, slow)
    const r = budgeted.query(q('ab'))
    expect(r.truncated).toBe(true)
    expect(r.total).toBeLessThan(20)
  })
})
