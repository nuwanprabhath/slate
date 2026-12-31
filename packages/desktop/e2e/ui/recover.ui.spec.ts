import { PageDoc, type RecoveredPage } from '@slate/core'
import { damageOnlyPage } from '../damagedPage'
import { createBoxAt, expect, test } from '../fixtures'
import { reviewUi } from './review'
import { stubInvoke, stubInvokeError } from './states'

const line = (text: string) => ({ type: 'paragraph', content: [{ type: 'text', text }] })

/** Every sentence the notice can hold at once, over boxes wider than a narrow window. */
function worst(): RecoveredPage {
  const p = new PageDoc()
  p.addBox({ x: 40, y: 20, width: 420, content: [{ type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Kitchen plan' }] }, line('Measure the window wall again before ordering.')] })
  p.addBox({ x: 40, y: 200, width: 1400, content: [line('Without the change Slate could not read:'), line('A very wide box, with enough text to need more than one line in a narrow window and to show that it wraps in place of being cut at the edge of the page. '.repeat(2))] })
  p.addBox({ x: 40, y: 500, width: 300, content: [{ type: 'codeBlock', content: [{ type: 'text', text: 'const total = 4 * 60' }] }] })
  return { damaged: true, page: p.doc.export({ mode: 'snapshot' }), unreadable: 1, leftOut: 3, twice: 2, gaveUp: true }
}

test('UI: a page that cannot be opened, before and after what was read is saved', async ({ app, page }) => {
  await createBoxAt(page, 60, 60)
  await page.keyboard.type('Groceries')
  await damageOnlyPage(page, 'Groceries')
  await expect(page.getByTestId('recovered-save')).toBeVisible()
  await reviewUi(app, page, 'recovered page')
  await page.getByTestId('recovered-save').click()
  await expect(page.getByTestId('recovered-open')).toBeVisible()
  await reviewUi(app, page, 'recovered page saved')
})

test('UI: a recovered page with everything there is to say, one with nothing readable, and one that could not be looked at', async ({ app, page }) => {
  await createBoxAt(page, 60, 60)
  await page.keyboard.type('x')
  await stubInvoke(app, 'docs:recover', worst())
  await damageOnlyPage(page, 'x')
  await expect(page.getByTestId('recovered-box')).toHaveCount(3)
  await reviewUi(app, page, 'recovered page worst case', { scroll: '.recovered' })
  await stubInvokeError(app, 'docs:append', 'no space left on device')
  await page.getByTestId('recovered-save').click()
  await expect(page.getByRole('alert')).toBeVisible()
  await reviewUi(app, page, 'recovered page not saved')

  await stubInvoke(app, 'docs:recover', { damaged: true, page: null, unreadable: 0, leftOut: 1, twice: 0, gaveUp: false } satisfies RecoveredPage)
  await page.reload()
  await expect(page.getByTestId('recovered-notice')).toContainText('Nothing on it could be read')
  await reviewUi(app, page, 'recovered page empty')
  await stubInvokeError(app, 'docs:recover', 'crashed')
  await page.reload()
  await expect(page.getByTestId('recovered-notice')).toContainText('could not open this page')
  await reviewUi(app, page, 'recovered page failed')
})
