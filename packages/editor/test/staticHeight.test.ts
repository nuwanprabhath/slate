// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest'
import { Editor } from '@tiptap/core'
import { LoroDoc } from 'loro-crdt'
import { writeContent } from '../src/content'
import { buildExtensions, schema } from '../src/extensions'
import { renderStaticHtml } from '../src/staticRender'

const text = (t: string) => ({ type: 'text', text: t })

// A box off screen is drawn without an editor, and its height is what "Re-arrange boxes" places the
// others by. An editor gives a line with nothing to sit on a <br>; without it that line is 0px tall.
describe('a static box', () => {
  it('keeps every line an editor would show', () => {
    const content = [
      { type: 'paragraph', content: [text('a')] },
      { type: 'paragraph' },
      { type: 'heading', attrs: { level: 2 } },
      { type: 'paragraph', content: [text('b'), { type: 'hardBreak' }] },
      { type: 'codeBlock', content: [text('c\n')] },
      { type: 'codeBlock' },
      { type: 'bulletList', content: [{ type: 'listItem', content: [{ type: 'paragraph' }] }] },
    ]
    const doc = new LoroDoc()
    const root = doc.getMap('content')
    writeContent(root, content)
    doc.commit()
    const drawn = document.createElement('div')
    drawn.append(renderStaticHtml(schema, doc, root.id, document)!)
    const editor = new Editor({ extensions: buildExtensions(), content: { type: 'doc', content } })
    const breaks = (el: Element) => Array.from(el.querySelectorAll('p, h2, pre'), (line) => line.querySelectorAll('br').length)
    expect(breaks(drawn)).toEqual(breaks(editor.view.dom))
    editor.destroy()
  })
})
