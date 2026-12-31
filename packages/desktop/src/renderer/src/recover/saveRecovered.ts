import { newId, type NotebookDoc, type TreeItem } from '@slate/core'
import { pageDocId } from '@slate/editor'
import type { SlateApi } from '../../../shared/api'

export interface Copy {
  /** The new page in the notebook's tree. */
  id: TreeItem['id']
  title: string
}

export const copyTitle = (title: string): string => `${title || 'Untitled page'} (recovered)`

function sectionOf(items: TreeItem[], pageId: string): { section: TreeItem; page: TreeItem } | undefined {
  for (const item of items) {
    const page = item.children.find((c) => c.pageId === pageId)
    const found = page ? { section: item, page } : sectionOf(item.children, pageId)
    if (found) return found
  }
  return undefined
}

/** A copy saved earlier, here or on another device, going by its title: it is an ordinary page and holds no mark. */
export function findCopy(nb: NotebookDoc, pageId: string): Copy | undefined {
  const at = sectionOf(nb.items(), pageId)
  const copy = at?.section.children.find((c) => c.pageId !== pageId && c.title === copyTitle(at.page.title))
  return copy && { id: copy.id, title: copy.title }
}

/** Saves under way, by the page they are of: a second press, or coming back to the page, joins the first. */
const saving = new Map<string, Promise<Copy>>()

/**
 * Saves what was read as a page of its own, after the one it came from. It is new in every way (its id, its boxes, its
 * history), so it syncs as any page does, and copies made on two devices are two pages that cannot mix. Nothing is
 * written to the page it came from.
 */
export function saveRecovered(nb: NotebookDoc, pageId: string, page: Uint8Array, docs: Pick<SlateApi['docs'], 'append' | 'remove'>): Promise<Copy> {
  const save = async (): Promise<Copy> => {
    if (!sectionOf(nb.items(), pageId)) throw new Error('The page is no longer in this notebook')
    const copyId = newId()
    // Stored first: a page in the notebook with nothing behind it would open empty.
    await docs.append(pageDocId(copyId), page)
    const at = sectionOf(nb.items(), pageId)
    if (!at) {
      await docs.remove(pageDocId(copyId))
      throw new Error('The page was removed meanwhile')
    }
    const title = copyTitle(at.page.title)
    const { id } = nb.addPage(at.section.id, title, copyId)
    // Agents may see the copy exactly as far as the page itself.
    if (at.page.access) nb.setAccess(id, at.page.access)
    nb.setLevel(id, at.page.level)
    nb.moveAfter(id, at.page.id)
    return { id, title }
  }
  const running = saving.get(pageId) ?? save().finally(() => saving.delete(pageId))
  saving.set(pageId, running)
  return running
}
