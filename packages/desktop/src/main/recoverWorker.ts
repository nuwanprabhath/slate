import { parentPort, workerData } from 'node:worker_threads'
import { recoverPage } from '@slate/core'

// Its own thread for its own Loro: every failed read costs that instance memory for good, and here it ends with the thread.
parentPort?.postMessage(recoverPage(workerData as Uint8Array[]))
