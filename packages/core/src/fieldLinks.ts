import { LoroList, LoroMap, LoroText } from 'loro-crdt'
import { withHandles, type Handles } from './handles'
import { isLinkHref } from './links'
import type { PageDoc } from './page'

// OneNote stores some links as Word-style field codes: a noncharacter (U+FDDF), `HYPERLINK`, the
// address in quotes and backslash switches, then the text the reader saw. They reach Slate as literal
// text through one2html, Graph and the clipboard.
const MARKER = /[\uFDD0-\uFDEF]/g
/** A quoted argument never holds a marker: an unclosed quote must not swallow the next field. */
const QUOTED = String.raw`"[^"\uFDD0-\uFDEF]*"`
/** Without the space before it: a global search that starts on `\s*` rescans every run of spaces from each space. */
const SWITCH_BODY = String.raw`\\(?:[lot]\s*${QUOTED}|[mnh](?![a-z]))`
const SWITCH = String.raw`\s*${SWITCH_BODY}`
const FIELD = new RegExp(String.raw`[\uFDD0-\uFDEF]\s*HYPERLINK(?![a-z])((?:${SWITCH})*(?:\s*${QUOTED})?(?:${SWITCH})*)`, 'g')

/** Where a field points (`href`) and what stands for it when it has no display text (`name`). */
function targetOf(args: string): { href?: string; name: string } | null {
  const anchor = /\\l\s*"([^"]*)"/.exec(args)?.[1]
  const url = /"([^"]*)"/.exec(args.replace(new RegExp(SWITCH_BODY, 'g'), ''))?.[1]
  if (url === undefined) return anchor === undefined ? null : { name: anchor }
  const href = anchor ? `${url}#${anchor}` : url
  return { name: href, ...(href !== '' && isLinkHref(href) ? { href } : {}) }
}

/** One run of a block's text, and whether it is already inside a link. */
export interface TextRun {
  text: string
  linked: boolean
}

export interface TextPiece {
  text: string
  href?: string
}

/** A change to the joined text: drop `[from, to)`, link it, or (empty range) insert there. */
interface Edit {
  from: number
  to: number
  drop?: boolean
  insert?: string
  href?: string
}

function fieldEdits(runs: readonly TextRun[], joined: string, starts: readonly number[]): Edit[] {
  const edits: Edit[] = []
  let run = 0
  for (const m of joined.matchAll(FIELD)) {
    const target = targetOf(m[1]!)
    if (!target) continue
    const end = m.index + m[0].length
    edits.push({ from: m.index, to: end, drop: true })
    // The run holding the code's last character.
    while (starts[run + 1]! < end) run++
    MARKER.lastIndex = end
    const next = MARKER.exec(joined)?.index ?? joined.length
    // The display text is the rest of that run, or the first run after it that shows anything.
    let shown = false
    for (let j = run, from = end; j < runs.length && from <= next; from = starts[++j]!) {
      const to = Math.min(starts[j + 1]!, next)
      if (to <= from || joined.slice(from, to).trim() === '') continue
      if (target.href !== undefined && !runs[j]!.linked) edits.push({ from, to, href: target.href })
      shown = true
      break
    }
    if (!shown) edits.push({ from: end, to: end, insert: target.name, ...(target.href !== undefined && !runs[run]!.linked ? { href: target.href } : {}) })
  }
  return edits
}

/**
 * Turns the field codes in one block's text into links. `runs` are the block's pieces of text in
 * order (a code can be split across them); the result has, for each, what replaces it, or null to
 * leave it as it is. Text the reader saw is never dropped: without display text the address stands
 * in, and an address a link may not carry leaves plain text.
 */
export function linkFieldRuns(runs: readonly TextRun[]): Array<TextPiece[] | null> {
  const starts = [0]
  for (const r of runs) starts.push(starts.at(-1)! + r.text.length)
  const joined = runs.map((r) => r.text).join('')
  const edits = joined.includes('HYPERLINK') ? fieldEdits(runs, joined, starts) : []
  let i = 0
  return runs.map((_, n) => {
    const start = starts[n]!
    const stop = starts[n + 1]!
    const pieces: TextPiece[] = []
    let cursor = start
    let touched = false
    const upTo = (to: number) => {
      if (to > cursor) pieces.push({ text: joined.slice(cursor, to) })
      cursor = Math.max(cursor, to)
    }
    for (; i < edits.length; i++) {
      const e = edits[i]!
      if (e.insert !== undefined ? e.from > stop : e.from >= stop) break
      touched = true
      upTo(Math.max(e.from, start))
      const to = Math.min(e.to, stop)
      if (e.insert !== undefined) pieces.push({ text: e.insert, ...(e.href !== undefined ? { href: e.href } : {}) })
      else if (!e.drop) pieces.push({ text: joined.slice(cursor, to), href: e.href! })
      cursor = Math.max(cursor, to)
      if (e.to > stop) break
    }
    upTo(stop)
    return touched ? pieces : null
  })
}

/** What the DOM pass needs of a node: the browser's DOM and linkedom's both have it. */
export interface FieldNode {
  readonly nodeType: number
  readonly nodeName: string
  readonly childNodes: ArrayLike<FieldNode>
  readonly textContent: string | null
}

export interface FieldDocument {
  createTextNode(data: string): unknown
  createElement(tag: 'a'): { textContent: string | null; setAttribute(name: string, value: string): void }
}

const BLOCKS = new Set(['ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'BODY', 'BR', 'CAPTION', 'DD', 'DIV', 'DL', 'DT', 'FIGURE', 'FOOTER', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'HEADER', 'HR', 'IMG', 'LI', 'NAV', 'OL', 'P', 'PRE', 'SECTION', 'TABLE', 'TBODY', 'TD', 'TFOOT', 'TH', 'THEAD', 'TR', 'UL'])

/** Turns the field codes under `root` into `<a>` elements, block by block. */
export function linkFieldCodesInDom(root: FieldNode, document: FieldDocument): void {
  if (!root.textContent?.includes('HYPERLINK')) return
  let texts: FieldNode[] = []
  let runs: TextRun[] = []
  const flush = () => {
    linkFieldRuns(runs).forEach((pieces, i) => {
      if (!pieces) return
      const nodes = pieces.map((p) => {
        if (p.href === undefined) return document.createTextNode(p.text)
        const a = document.createElement('a')
        a.setAttribute('href', p.href)
        a.textContent = p.text
        return a
      })
      ;(texts[i] as unknown as { replaceWith(...nodes: unknown[]): void }).replaceWith(...nodes)
    })
    texts = []
    runs = []
  }
  const visit = (node: FieldNode, linked: boolean) => {
    if (node.nodeType === 3) {
      texts.push(node)
      runs.push({ text: node.textContent ?? '', linked })
      return
    }
    const tag = node.nodeName.toUpperCase()
    if (tag === 'SCRIPT' || tag === 'STYLE') return
    const block = BLOCKS.has(tag)
    if (block) flush()
    for (const child of Array.from(node.childNodes)) visit(child, linked || tag === 'A')
    if (block) flush()
  }
  visit(root, false)
  flush()
}

// What earlier versions stored: exactly U+FDDF, `HYPERLINK` and the quoted address.
const STORED = /\uFDDFHYPERLINK\s+"([^"\uFDD0-\uFDEF]*)"/g

/**
 * Only deletes and marks, never inserts, so two devices repairing the same page merge to the same
 * text. Without display text the address already inside the code is what stays.
 */
function repairText(text: LoroText): boolean {
  const value = text.toString()
  if (!value.includes('\uFDDFHYPERLINK')) return false
  // One stored run (same formatting) per delta op: where an imported run ended.
  const ends: Array<{ end: number; linked: boolean }> = []
  for (const op of text.toDelta()) {
    if (typeof op.insert === 'string') ends.push({ end: (ends.at(-1)?.end ?? 0) + op.insert.length, linked: Boolean(op.attributes?.link) })
  }
  const found = [...value.matchAll(STORED)]
  // Back to front, so the offsets before each change still hold.
  for (const m of found.reverse()) {
    const url = m[1]!
    const end = m.index + m[0].length
    const run = ends.find((r) => r.end > end)
    MARKER.lastIndex = end
    const to = Math.min(run?.end ?? end, MARKER.exec(value)?.index ?? value.length)
    const safe = url !== '' && isLinkHref(url)
    if (value.slice(end, to).trim() !== '') {
      if (safe && !run!.linked) text.mark({ start: end, end: to }, 'link', { href: url })
      text.delete(m.index, m[0].length)
      continue
    }
    const at = end - 1 - url.length
    if (safe) text.mark({ start: at, end: end - 1 }, 'link', { href: url })
    text.delete(end - 1, 1)
    text.delete(m.index, at - m.index)
  }
  return found.length > 0
}

/**
 * Repairs pages imported before field codes were converted: turns the stored literal codes into
 * links and commits under `origin` (a sys:* one, so undo never brings the codes back). Code blocks
 * hold no links and are left alone. Returns whether anything changed; a second run changes nothing.
 */
export function repairFieldLinks(page: PageDoc, origin: string): boolean {
  return withHandles((h: Handles) => {
    // Every box is read before anything is written: a page that turns out unreadable halfway stays as it was.
    const found: LoroText[] = []
    const visit = (node: LoroMap): void => {
      const children = h.own(node.get('children'))
      if (!(children instanceof LoroList)) return
      const code = h.own(node.get('nodeName')) === 'codeBlock'
      for (const child of h.own(children.toArray())) {
        if (child instanceof LoroMap) visit(child)
        else if (child instanceof LoroText && !code && child.toString().includes('\uFDDF')) found.push(child)
      }
    }
    for (const box of page.listBoxes()) {
      const root = h.own(page.contentMap(box.id))
      if (root) visit(root)
    }
    if (found.length === 0) return false
    page.doc.configTextStyle({ link: { expand: 'none' } })
    let changed = false
    for (const text of found) changed = repairText(text) || changed
    if (changed) page.doc.commit({ origin })
    return changed
  })
}
