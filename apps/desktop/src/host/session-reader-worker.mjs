import { readFileSync } from 'node:fs'
import { parentPort, workerData } from 'node:worker_threads'
import { projectSession } from './session-projection.js'

try {
  parentPort.postMessage(projectSession(JSON.parse(readFileSync(workerData, 'utf8'))))
} catch {
  parentPort.postMessage({ history: [], meta: null })
}
