import { DOMSerializer, type Node as PMNode, type Schema } from '@tiptap/pm/model'
import { LoroMap, type ContainerID, type LoroDoc } from 'loro-crdt'
import { createNodeFromLoroObj, type LoroNode } from 'loro-prosemirror'

/** A box's content as a ProseMirror doc, read straight from Loro without an editor. Null when empty. */
export function loadBoxNode(schema: Schema, doc: LoroDoc, contentId: ContainerID): PMNode | null {
  const map = doc.getContainerById(contentId)
  if (!(map instanceof LoroMap) || map.size === 0) return null
  return createNodeFromLoroObj(schema, map as unknown as LoroNode, new Map())
}

/**
 * An editor gives a line that ends in nothing (empty, or after a line break) a `<br>` to stand on;
 * without one it is 0px tall, so an off-screen box would measure short and "Re-arrange boxes" would
 * leave the box under it overlapped once it was scrolled into view.
 */
function keepEmptyLines(fragment: DocumentFragment, document: Document): void {
  for (const line of Array.from(fragment.querySelectorAll('p, h1, h2, h3, h4, h5, h6, pre > code'))) {
    const last = line.lastChild
    if (!last || last.nodeName === 'BR' || last.textContent?.endsWith('\n')) line.append(document.createElement('br'))
  }
}

/** Renders a box's content without an editor (used for off-screen boxes). Null when empty. */
export function renderStaticHtml(schema: Schema, doc: LoroDoc, contentId: ContainerID, document: Document): DocumentFragment | null {
  const node = loadBoxNode(schema, doc, contentId)
  if (!node) return null
  const fragment = DOMSerializer.fromSchema(schema).serializeFragment(node.content, { document }) as DocumentFragment
  keepEmptyLines(fragment, document)
  return fragment
}
