import { damageOnlyPage, storedPages, storedRows, storedWith } from './damagedPage'
import { createBoxAt, expect, test } from './fixtures'

test('a page that cannot be opened shows what can be read, and one press saves that as a page like any other', async ({ page }) => {
  await createBoxAt(page, 60, 60)
  await page.keyboard.type('Still here')
  await createBoxAt(page, 60, 260)
  await page.keyboard.type('And this')
  await page.getByTestId('page-title').fill('Plan')
  const docId = await damageOnlyPage(page, 'And this')

  await expect(page.getByTestId('recovered-notice')).toContainText('This page cannot be opened for editing')
  await expect(page.getByTestId('recovered-notice')).toContainText('1 stored change could not be read')
  await expect(page.getByTestId('recovered-box')).toHaveText(['Still here', 'And this'])
  await expect(page.getByTestId('canvas')).toHaveCount(0)
  // Looking writes nothing, neither here nor anywhere else.
  const before = await storedRows(page, docId)
  await page.getByTestId('recovered-box').first().click()
  await page.keyboard.type('typed over it')
  expect(await storedRows(page, docId)).toEqual(before)

  await page.getByTestId('recovered-save').dblclick()
  await expect(page.getByTestId('recovered-saved')).toHaveText('Saved as “Plan (recovered)”.')
  await expect(page.getByTestId('recovered-save')).toHaveCount(0)
  const pages = await storedPages(page)
  expect(pages).toHaveLength(2)
  expect(await storedRows(page, docId)).toEqual(before)

  await page.getByTestId('recovered-open').click()
  await expect(page.getByTestId('page-title')).toHaveValue('Plan (recovered)')
  await expect(page.getByTestId('canvas')).toContainText('Still here')
  await createBoxAt(page, 60, 460)
  await page.keyboard.type('Written after')
  await storedWith(page, pages.find((id) => id !== docId)!, 'Written after')
  await page.reload()
  await expect(page.getByTestId('canvas')).toContainText('Written after')

  // Back at the page itself, the copy is pointed to and another takes a press that says so.
  await page.getByTestId('page-item').filter({ hasText: /^Plan$/ }).click()
  await expect(page.getByTestId('recovered-saved')).toHaveText('“Plan (recovered)” is already in this section.')
  await expect(page.getByTestId('recovered-save')).toHaveText('Save another copy')
})
