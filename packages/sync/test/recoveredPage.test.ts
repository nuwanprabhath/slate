import { expect, it } from 'vitest'
import { PageDoc, recoverPage } from '@slate/core'
import { SyncEngine } from '../src/engine'
import { memoryDrive } from './memoryDrive'
import { addTextBox, appendText, boxText, editPage, memoryLocal } from './memoryLocal'

const PAGE = 'page:11111111-1111-4111-8111-111111111111'
const COPIES = ['page:22222222-2222-4222-8222-222222222222', 'page:33333333-3333-4333-8333-333333333333'] as const

it('a page saved from what could be read syncs and merges as any page, also when two devices each saved one', async () => {
  const remote = memoryDrive()
  const [a, b] = [memoryLocal(), memoryLocal()]
  const sync = (local: typeof a, id: string) => new SyncEngine({ local, remote, deviceId: id, deviceName: id }).syncOnce()
  editPage(a, PAGE, (p) => addTextBox(p, 'kept'))
  await sync(a, 'A')
  await sync(b, 'B')
  // Each device has a row of its own that cannot be read, and saves what it could read.
  for (const [i, local] of [a, b].entries()) {
    const got = recoverPage([...(await local.loadDoc(PAGE)), new Uint8Array(40).fill(7)])
    expect(got).toMatchObject({ damaged: true, leftOut: 1 })
    local.docs.set(COPIES[i]!, [])
    editPage(local, COPIES[i]!, (p) => p.doc.import(got.page!))
  }
  for (const [local, id] of [[a, 'A'], [b, 'B'], [a, 'A']] as const) expect(await sync(local, id)).toMatchObject({ status: 'idle-synced', conflicts: 0 })
  const texts = (local: typeof a, docId: string) => {
    const page = new PageDoc(local.doc(docId))
    return page.listBoxes().map((box) => boxText(page, box.id))
  }
  for (const local of [a, b]) for (const copy of COPIES) expect(texts(local, copy)).toEqual(['kept'])
  // Both edit one of them.
  for (const [local, add] of [[a, ' by A'], [b, ' by B']] as const) editPage(local, COPIES[0], (p) => appendText(p, p.listBoxes()[0]!.id, add))
  for (const [local, id] of [[a, 'A'], [b, 'B'], [a, 'A']] as const) await sync(local, id)
  expect(texts(a, COPIES[0])).toEqual(texts(b, COPIES[0]))
  expect(texts(a, COPIES[0])[0]).toMatch(/by A.*by B|by B.*by A/)
  expect(texts(a, COPIES[1])).toEqual(['kept'])
})
