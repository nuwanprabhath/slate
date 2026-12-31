import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import type { RecoveredPage } from '@slate/core'

/** A page of hundreds of damaged changes is given up on; the app itself never waits, only the screen that asked. */
const TIMEOUT_MS = 60_000

const recoverWorker = (parts: Uint8Array[]): Worker => new Worker(join(__dirname, 'recoverWorker.js'), { workerData: parts, env: {} })

/** Reads what can still be read of a page that does not open (core's `recoverPage`), off the main thread. Writes nothing. */
export async function recoverStored(parts: Uint8Array[], start = recoverWorker, timeoutMs = TIMEOUT_MS): Promise<RecoveredPage> {
  const worker = start(parts)
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await new Promise<RecoveredPage>((resolve, reject) => {
      worker.once('message', resolve)
      worker.once('error', reject)
      worker.once('exit', () => reject(new Error('The page could not be read')))
      timer = setTimeout(() => reject(new Error('Reading the page took too long')), timeoutMs)
    })
  } finally {
    clearTimeout(timer)
    void worker.terminate()
  }
}
