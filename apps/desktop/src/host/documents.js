import { ipcMain, shell } from 'electron'
import { mkdir, readFile, readdir, rename, stat, writeFile } from 'node:fs/promises'
import { extname, join } from 'node:path'
import { resolveMicaHome } from '@packages/mica-config/index.js'
import { writeTextFileAtomic } from '@packages/mica-config/atomicWrite.js'
import {
  documentTitle,
  isDocumentFileName,
  nextDocumentFileName,
  normalizeDocumentFileName,
  orderDocuments
} from './documents-model.js'

/**
 * 侧栏 Recent 分区里的「文本文件」。
 *
 * 它们就是磁盘上的真实文件：`$MICA_HOME/documents/<名字>.md`。这样点击一行交给编辑器
 * 那条现成的链路（`files:read` / `files:write` + monaco）就能读、能改、能 ⌘S 保存，
 * 不需要为「文档」再造一套持久化与保存协议。
 *
 * 两处自己的状态：
 * - 目录之外的顺序表 `$MICA_HOME/documents.json`（侧栏拖动排序）；
 * - 文件本身的名字就是标题（`未命名.md` → 「未命名」）。
 *
 * 只认文本扩展名：这个目录是用户自己的，往里丢一个 pdf 不该在侧栏变成一行打不开的文件。
 */

const MAX_DOCUMENTS = 500
const INDEX_VERSION = 1

function micaHome() {
  return process.env.MICA_HOME || resolveMicaHome()
}

function documentsDirectory() {
  return join(micaHome(), 'documents')
}

function indexFile() {
  return join(micaHome(), 'documents.json')
}

async function readOrder() {
  try {
    const raw = JSON.parse(await readFile(indexFile(), 'utf8'))
    return Array.isArray(raw?.order) ? raw.order.filter((id) => typeof id === 'string') : []
  } catch {
    return []
  }
}

function writeOrder(order) {
  writeTextFileAtomic(
    indexFile(),
    `${JSON.stringify({ version: INDEX_VERSION, order }, null, 2)}\n`
  )
}

function documentPath(id) {
  if (!isDocumentFileName(id)) throw new Error('文件不存在或不是文本文件')
  return join(documentsDirectory(), id)
}

export async function listDocuments() {
  const directory = documentsDirectory()
  await mkdir(directory, { recursive: true })
  const entries = await readdir(directory, { withFileTypes: true })
  const files = []
  for (const entry of entries) {
    if (!entry.isFile() || !isDocumentFileName(entry.name)) continue
    const info = await stat(join(directory, entry.name)).catch(() => null)
    if (!info) continue
    files.push({
      id: entry.name,
      name: documentTitle(entry.name),
      path: join(directory, entry.name),
      size: info.size,
      updatedAt: info.mtimeMs
    })
  }
  return orderDocuments(files, await readOrder()).slice(0, MAX_DOCUMENTS)
}

export async function createDocument({ name } = {}) {
  const directory = documentsDirectory()
  await mkdir(directory, { recursive: true })
  const current = await listDocuments()
  const taken = current.map((file) => file.id)
  const wanted = normalizeDocumentFileName(name)
  const fileName = wanted
    ? taken.some((id) => id.toLowerCase() === wanted.toLowerCase())
      ? nextDocumentFileName(taken, documentTitle(wanted), extname(wanted))
      : wanted
    : nextDocumentFileName(taken)
  // `wx`：同名文件已经存在时直接失败，不覆盖用户可能写过的内容
  await writeFile(join(directory, fileName), '', { flag: 'wx', mode: 0o600 })
  const order = await readOrder()
  writeOrder([fileName, ...order.filter((id) => id !== fileName)])
  return listDocuments()
}

export async function renameDocument({ id, name } = {}) {
  const source = documentPath(id)
  const next = normalizeDocumentFileName(name)
  if (!next) throw new Error('文件名不能为空')
  if (next === id) return listDocuments()
  const current = await listDocuments()
  if (current.some((file) => file.id.toLowerCase() === next.toLowerCase())) {
    throw new Error('已经有同名文件了')
  }
  await rename(source, join(documentsDirectory(), next))
  writeOrder((await readOrder()).map((item) => (item === id ? next : item)))
  return listDocuments()
}

export async function deleteDocument({ id } = {}) {
  // 进废纸篓而不是直接删：侧栏一次误点不该销毁用户写的东西
  await shell.trashItem(documentPath(id))
  writeOrder((await readOrder()).filter((item) => item !== id))
  return listDocuments()
}

export async function reorderDocuments({ ids } = {}) {
  const current = await listDocuments()
  const known = new Set(current.map((file) => file.id))
  const order = (Array.isArray(ids) ? ids : []).filter(
    (id, index, list) => known.has(id) && list.indexOf(id) === index
  )
  writeOrder(order)
  return listDocuments()
}

export function registerDocumentsIpc() {
  ipcMain.handle('documents:list', () => listDocuments())
  ipcMain.handle('documents:create', (_event, payload = {}) => createDocument(payload))
  ipcMain.handle('documents:rename', (_event, payload = {}) => renameDocument(payload))
  ipcMain.handle('documents:delete', (_event, payload = {}) => deleteDocument(payload))
  ipcMain.handle('documents:order', (_event, payload = {}) => reorderDocuments(payload))
}
