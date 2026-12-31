import type { Page } from '@playwright/test'
import { PageDoc } from '@slate/core'
import { expect } from './fixtures'

export const storedRows = async (page: Page, docId: string): Promise<Uint8Array[]> =>
  (await page.evaluate(async (id) => (await window.slate.docs.load(id)).map((r) => Array.from(r)), docId)).map((r) => Uint8Array.from(r))

export const storedPages = (page: Page): Promise<string[]> => page.evaluate(() => window.slate.docs.list('page:'))

/** Resolves once the stored page holds `text`: typing is on screen before it is stored. */
export async function storedWith(page: Page, docId: string, text: string): Promise<void> {
  await expect
    .poll(async () => {
      const doc = PageDoc.fromUpdates(await storedRows(page, docId))
      return JSON.stringify(doc.listBoxes().map((b) => doc.boxContent(b.id)))
    })
    .toContain(text)
}

/** Stores bytes that are no change of Slate's as part of the only page there is, and opens it again. */
export async function damageOnlyPage(page: Page, lastTyped: string): Promise<string> {
  await expect.poll(() => storedPages(page)).toHaveLength(1)
  const docId = (await storedPages(page))[0]!
  await storedWith(page, docId, lastTyped)
  await page.evaluate((id) => window.slate.docs.append(id, Uint8Array.from({ length: 60 }, (_, i) => (i * 37 + 11) % 256)), docId)
  await page.reload()
  return docId
}
