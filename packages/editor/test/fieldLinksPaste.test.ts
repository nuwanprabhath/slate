// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest'
import { Editor } from '@tiptap/core'
import { cleanPastedHtml } from '../src/clipboard'
import { buildExtensions } from '../src/extensions'
import { linkedTextBlocks, pastePlain, PastedLinks } from '../src/links'

const FIELD = '\uFDDFHYPERLINK "https://example.com/a"'
const LINK = '<a href="https://example.com/a">the docs</a>'

describe('pasting OneNote field codes', () => {
  it('turns one in pasted HTML into a link, split across spans or not', () => {
    expect(cleanPastedHtml(`<p>see ${FIELD}the docs</p>`)).toBe(`<p>see ${LINK}</p>`)
    expect(cleanPastedHtml(`<p>see <span>\uFDDF</span><span>HYPERLINK "https://example.com/a"</span><span>the docs</span></p>`)).toBe(`<p>see ${LINK}</p>`)
  })

  it('keeps only the text of an unsafe one', () => {
    expect(cleanPastedHtml('<p>\uFDDFHYPERLINK "javascript:alert(1)"click</p>')).toBe('<p>click</p>')
  })

  it('leaves the word HYPERLINK in a sentence alone', () => {
    expect(cleanPastedHtml('<p>HYPERLINK "https://example.com" is a field</p>')).toBe('<p>HYPERLINK "https://example.com" is a field</p>')
  })

  it('links one in text pasted onto the canvas, with address linking off too', () => {
    expect(linkedTextBlocks(`see ${FIELD}the docs`, false)).toEqual([
      { type: 'paragraph', content: [{ type: 'text', text: 'see ' }, { type: 'text', text: 'the docs', marks: [{ type: 'link', attrs: { href: 'https://example.com/a' } }] }] },
    ])
  })

  it('links one in plain text pasted into a box, but not on Paste as plain text', () => {
    const paste = (plain: boolean) => {
      const editor = new Editor({ extensions: [...buildExtensions(), PastedLinks.configure({ enabled: false })] })
      if (plain) pastePlain(editor.view, `${FIELD}the docs`)
      else editor.view.pasteText(`${FIELD}the docs`)
      const html = editor.getHTML()
      editor.destroy()
      return html
    }
    expect(paste(false)).toMatch(/^<p><a [^>]*href="https:\/\/example.com\/a"[^>]*>the docs<\/a><\/p>$/)
    expect(paste(true)).toContain('HYPERLINK')
  })
})
