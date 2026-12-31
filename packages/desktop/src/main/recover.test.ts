import { Worker } from 'node:worker_threads'
import { expect, it } from 'vitest'
import { recoverStored } from './recover'

const running = (code: string) => {
  let ended: Promise<unknown> = Promise.resolve()
  const start = (parts: Uint8Array[]) => {
    const worker = new Worker(`const { parentPort, workerData } = require('node:worker_threads'); ${code}`, { eval: true, workerData: parts })
    ended = new Promise((resolve) => worker.once('exit', resolve))
    return worker
  }
  return { start, ended: () => ended }
}

it('gives what the worker read of the stored parts, and ends the worker', async () => {
  const w = running('parentPort.postMessage({ unreadable: workerData[0].length }); setInterval(() => {}, 1000)')
  expect(await recoverStored([new Uint8Array(3)], w.start)).toEqual({ unreadable: 3 })
  await w.ended()
})

it('fails, and does not hang, when the worker crashes, ends without an answer or never ends', async () => {
  await expect(recoverStored([], running('throw new Error("broken")').start)).rejects.toThrow('broken')
  await expect(recoverStored([], running('').start)).rejects.toThrow('could not be read')
  const w = running('setInterval(() => {}, 1000)')
  await expect(recoverStored([], w.start, 200)).rejects.toThrow('too long')
  await w.ended()
})
