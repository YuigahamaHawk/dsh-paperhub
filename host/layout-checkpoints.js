import { open, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { writeBytesFile, writeJsonFile, removeFile } from './paths.js'
import { isPlainObject, newId, sha256 } from './util.js'

// A page is durable only once the index names its immutable file. A crash before
// the index rename leaves an unreferenced file, never a partially published page.
const filenameFor = (dir, file) => {
  if (typeof file !== 'string' || !/^[a-f\d]{32}\.json$/.test(file)) throw new Error('Invalid layout checkpoint filename')
  return join(dir, file)
}
export const contentRevision = record => record.revision ?? (Number.isFinite(record.savedAt)
  ? 'legacy-' + record.savedAt : 'legacy-' + sha256(JSON.stringify(record.content)))
export function layoutRevision(base, index) {
  if (!index?.meta || index.base !== base) return base
  return index.revision ?? 'layout-' + sha256(JSON.stringify([index.pages, index.meta]))
}

// The store puts revision (savedAt in legacy archives) before the large content field.
// Read just the header to fence late requests after a restore or a full-document save.
export async function readContentRevision(path) {
  let handle
  try { handle = await open(path, 'r') } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
  try {
    const header = Buffer.alloc(512)
    const {bytesRead} = await handle.read(header, 0, header.length, 0)
    const beforeContent = header.toString('utf8', 0, bytesRead).split(/"content"\s*:/, 1)[0]
    const revision = /"revision"\s*:\s*"([a-f\d]{32})"/.exec(beforeContent)
    if (revision) return revision[1]
    const saved = /"savedAt"\s*:\s*(\d+)\s*[,}]/.exec(beforeContent)
    if (saved) return 'legacy-' + Number(saved[1])
    // Unusual legacy envelopes still work with their original key order.
    return contentRevision(JSON.parse(await handle.readFile('utf8')))
  } finally {
    await handle.close()
  }
}

export async function readLayoutIndex(dir) {
  try {
    const index = JSON.parse(await readFile(join(dir, 'index.json'), 'utf8'))
    if (index?.version !== 1 || !isPlainObject(index.pages) || typeof index.base !== 'string' ||
      !/^[a-f\d]{32}$/.test(index.runId) || (Object.keys(index.pages).length && !isPlainObject(index.meta))) {
      throw new Error('Invalid layout checkpoint index')
    }
    return index
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

export function beginLayoutIndex(dir, base, previous) {
  const index = { version: 1, base, revision: layoutRevision(base, previous), runId: newId(32),
    pages: previous?.base === base ? previous.pages : {}, meta: previous?.base === base ? previous.meta : null }
  return writeJsonFile(join(dir, 'index.json'), index, 0).then(() => ({runId: index.runId}))
}

export async function writeLayoutPage(dir, index, page, meta) {
  const n = page?.n
  if (!Number.isSafeInteger(n) || n < 1 || !Array.isArray(page.blocks) || !isPlainObject(page.vision)) {
    throw new Error('Invalid visual layout page checkpoint')
  }
  if (!isPlainObject(meta) || !Array.isArray(meta.toc) || !Array.isArray(meta.figurePages) ||
    !Array.isArray(meta.visionLayoutErrors) || typeof meta.visionLayoutModel !== 'string') {
    throw new Error('Invalid visual layout checkpoint metadata')
  }
  const progress = {toc: meta.toc, figurePages: meta.figurePages,
    visionLayoutModel: meta.visionLayoutModel, visionLayoutErrors: meta.visionLayoutErrors}
  const pageJson = JSON.stringify(page)
  const file = sha256(index.runId + '\n' + JSON.stringify(progress) + '\n' + pageJson).slice(0,32) + '.json'
  // Replaying a lost acknowledgement must not roll back metadata for a later page.
  if (index.pages[n] === file) return { ok: true, revision: index.revision }
  const path = filenameFor(dir, file)
  const previous = index.pages[n] && filenameFor(dir, index.pages[n])
  const next = { ...index, pages: { ...index.pages, [n]: file }, meta: progress, revision: 'layout-' + newId(32) }
  await writeBytesFile(path, pageJson)
  try {
    await writeJsonFile(join(dir, 'index.json'), next, 0)
  } catch (error) {
    await removeFile(path)
    throw error
  }
  if (previous) await removeFile(previous)
  return {ok: true, revision: next.revision}
}

export async function materializeLayout(dir, record, index) {
  const content = record?.content
  if (!content || !index?.meta || contentRevision(record) !== index.base) return content ?? null
  const pages = []
  let applied = 0
  for (const page of content.pages) {
    const file = index.pages[page.n]
    if (file) {
      const saved = JSON.parse(await readFile(filenameFor(dir, file), 'utf8'))
      if (saved?.n !== page.n || !Array.isArray(saved.blocks)) throw new Error('Invalid saved layout page ' + page.n)
      pages.push(saved)
      applied++
    } else if (Array.isArray(page.flowBaseBlocks)) {
      // The first visual page commit restores pre-merge paragraph flow document-wide.
      // Recreate that transformation without sending these other pages back to Host.
      const {flowBaseBlocks, ...rest} = page
      pages.push({...rest, blocks: flowBaseBlocks})
    } else {
      pages.push(page)
    }
  }
  if (applied !== Object.keys(index.pages).length) throw new Error('Layout checkpoints do not match the saved document pages')
  const {parser, ...base} = content
  return {...base, pages, ...index.meta, aiRefined: true, visionLayoutStatus: 'partial'}
}
