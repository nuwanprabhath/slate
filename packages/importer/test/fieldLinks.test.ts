import { describe, expect, it } from 'vitest'
import type { PMJSON } from '@slate/core'
import { mapOneNotePage } from '../src/map'
import { normalizeOne2HtmlPage } from '../src/one2html'

const URL_A = 'https://example.com/a?x=1&amp;y=2'
const HREF_A = 'https://example.com/a?x=1&y=2'
const FIELD = `\uFDDFHYPERLINK "${URL_A}"`

const one2html = (inner: string) =>
  `<html><head><title>T</title></head><body><div style="left:48px;position:absolute;top:24px;max-width:600px"><div class="outline-element"><p>${inner}</p></div></div></body></html>`
/** The Graph import path: the mapper reads Graph's HTML, with no one2html pass before it. */
const graph = (inner: string) => `<html><head><title>T</title></head><body data-absolute-enabled="true"><div style="position:absolute;left:48px;top:120px;width:600px"><p>${inner}</p></div></body></html>`

const runs = (node: PMJSON): Array<[string, string?]> =>
  node.type === 'text' ? [[node.text!, node.marks?.find((m) => m.type === 'link')?.attrs?.href as string | undefined]] : (node.content ?? []).flatMap(runs)

/** The page's text as [text, href?] pairs. */
const imported = (html: string): Array<[string, string?]> =>
  mapOneNotePage(html)
    .boxes.flatMap((b) => b.blocks)
    .flatMap(runs)
    .map(([text, href]) => (href === undefined ? [text] : [text, href]))

const CASES: Array<[string, string, Array<[string, string?]>]> = [
  ['the plain shape', `see ${FIELD}the docs`, [['see '], ['the docs', HREF_A]]],
  ['display text in the next run', `see ${FIELD}<span>the docs</span><span> today</span>`, [['see '], ['the docs', HREF_A], [' today']]],
  ['the marker in a run of its own', `see <span>\uFDDF</span><span>HYPERLINK "${URL_A}"</span><span>the docs</span>`, [['see '], ['the docs', HREF_A]]],
  ['the url split across runs', '<span>\uFDDFHYPERLINK "https://exam</span><span>ple.com/a"</span><span>the docs</span>', [['the docs', 'https://example.com/a']]],
  ['an entity-escaped quote', '\uFDDFHYPERLINK &quot;https://example.com/a&quot;the docs', [['the docs', 'https://example.com/a']]],
  ['a switch after the url', `${FIELD} \\t "_blank"the docs`, [['the docs', HREF_A]]],
  ['a bookmark switch after the url', '\uFDDFHYPERLINK "https://example.com/a" \\l "part"the docs', [['the docs', 'https://example.com/a#part']]],
  ['a switch before the url', '\uFDDFHYPERLINK \\n \\o "tip" "https://example.com/a"the docs', [['the docs', 'https://example.com/a']]],
  ['a bookmark with no url', 'see \uFDDFHYPERLINK \\l "_Toc1"the heading', [['see the heading']]],
  ['another noncharacter marker', `\uFDD0HYPERLINK "${URL_A}"the docs`, [['the docs', HREF_A]]],
  ['no display text', `see ${FIELD}`, [['see '], [HREF_A, HREF_A]]],
  ['an unsafe scheme', 'run \uFDDFHYPERLINK "javascript:alert(1)"this now', [['run this now']]],
  ['an unsafe scheme with no display text', 'run \uFDDFHYPERLINK "file:///etc/passwd"', [['run file:///etc/passwd']]],
  ['a field before an existing link', `${FIELD}<a href="${URL_A}">the docs</a>`, [['the docs', HREF_A]]],
  ['a field inside an existing link', `<a href="${URL_A}">${FIELD}the docs</a>`, [['the docs', HREF_A]]],
  ['formatted display text', `${FIELD}<span style="font-weight:bold">bold docs</span> after`, [['bold docs', HREF_A], [' after']]],
]

describe.each([
  ['one2html', (inner: string) => normalizeOne2HtmlPage(one2html(inner))],
  ['Graph', graph],
])('OneNote field codes on the %s import path', (_path, page) => {
  it.each(CASES)('%s', (_name, inner, want) => {
    expect(imported(page(inner))).toEqual(want)
  })

  it('leaves a sentence with the word HYPERLINK alone', () => {
    const text = 'Type HYPERLINK "https://example.com" to add one'
    expect(imported(page(text))).toEqual([[text]])
  })
})
