import { findNearestBlockId } from './reflow.js'
import { printedSectionOutline } from './pdf-sections.js'

const pdfBookmark = entry => typeof entry?.id === 'string' && entry.id.startsWith('pdf-toc-')
const normalizedTitle = text => String(text ?? '').normalize('NFKC').replace(/\s+/g, '').toLowerCase()
const printedTitle = text => String(text ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase()
const prose = block => block.kind === 'heading' || block.kind === 'paragraph'

// Match a complete source line. A title repeated on the page (e.g. a running
// header) supplies no location evidence on its own.
function uniqueTitleLine(blocks, title) {
  if (!title) return null
  let match = null
  for (const block of blocks) {
    if (!prose(block) || printedTitle(block.text) !== title) continue
    if (match) return null
    match = block
  }
  return match
}

export function printedBookmarkHeadings(toc, page, source) {
  const entries = (toc ?? []).filter(entry => pdfBookmark(entry) && entry.page === page)
  const headings = new Map()
  for (const entry of entries) {
    const match = uniqueTitleLine(source, printedTitle(entry.title))
    // Duplicate bookmarks pointing into the same page can represent different
    // sections with identical names. In that case neither establishes a level.
    if (match) headings.set(match.id, headings.has(match.id) ? null : entry)
  }
  return headings
}

export function pdfBookmarkTarget(entry, pages) {
  const title = normalizedTitle(entry.title)
  const page = pages.find(page => page.n === entry.page)
  const blocks = page?.blocks ?? []
  const headings = blocks.filter(block =>
    block.kind === 'heading' && normalizedTitle(block.text) === title)
  if (headings.length === 1) return headings[0].id
  const line = uniqueTitleLine(page?.sourceBlocks ?? page?.visionSourceBlocks ?? blocks, printedTitle(entry.title))
  if (line) {
    const owners = blocks.filter(block => prose(block) && (block.id === line.id || block.sourceIds?.includes(line.id)))
    if (owners.length === 1) return owners[0].id
  }
  const anchored = entry.blockId && blocks.find(block => block.id === entry.blockId || block.sourceIds?.includes(entry.blockId))
  return anchored?.id ?? findNearestBlockId(pages, entry.page)
}

// Visual layout can replace the original anchor block. Keep the author's
// hierarchy and bind each bookmark to the new heading or its original page.
export function remapPdfBookmarks(content, pages, cachedTargets) {
  const entries = (content.toc ?? []).filter(pdfBookmark)
  if (!entries.length) return []
  const oldPages = entries.some(entry => entry.page == null)
    ? new Map(content.pages.flatMap(page => (page.blocks ?? []).map(block => [block.id, page.n]))) : null
  const byNumber = new Map(pages.map(page => [page.n, page]))
  return entries.map(({ blockId, ...entry }) => {
    const page = entry.page ?? oldPages?.get(blockId)
    const source = byNumber.get(page)
    const anchors = source && cachedTargets?.get(source)
    const previous = anchors?.get(entry.id)
    let target
    if (previous && previous.title === entry.title && (blockId === previous.input || blockId === previous.target)) {
      target = previous.target
    } else if (source) {
      target = pdfBookmarkTarget({ ...entry, page, blockId }, [source])
      if (target && cachedTargets) {
        const map = anchors ?? new Map()
        map.set(entry.id, { title: entry.title, input: blockId, target })
        if (!anchors) cachedTargets.set(source, map)
      }
    }
    // An empty page's fallback can change when another page acquires text.
    target ??= findNearestBlockId(pages, page)
    return target ? { ...entry, page, blockId: target } : entry
  })
}

// Older saved layouts may still point several bookmarks at the page's first
// block. Resolve their displayed targets without rewriting the saved document.
export function readingOutline(content, cachedTargets) {
  const toc = Array.isArray(content?.toc) ? content.toc : []
  if (!Array.isArray(content?.pages)) return toc
  if (!toc.some(pdfBookmark)) {
    // Previously imported PDFs can use the printed outline without re-extraction.
    if (!content.visionLayoutStatus && toc.every(entry => entry.id?.startsWith('h-toc-'))) return printedSectionOutline(content.pages, toc)
    return toc
  }
  const remapped = remapPdfBookmarks(content, content.pages, cachedTargets)
  if (remapped.length === toc.length) return remapped
  const byId = new Map(remapped.map(entry => [entry.id, entry]))
  return toc.map(entry => byId.get(entry.id) ?? entry)
}

export function outlineLevels(entries, format) {
  if (!entries.length) return []
  const levels = entries.map(entry => Math.max(1, Math.min(6, Number(entry.level) || 1)))
  const base = Math.min(...levels)
  const declared = levels.map(level => level - base + 1)
  if ((format === 'epub' || entries.every(pdfBookmark)) && declared.some(level => level > 1)) return declared

  let chapter = '', numberedSection = false, letter = '', appendix = ''
  return entries.map((entry, index) => {
    const title = String(entry.title ?? '').trim()
    const number = title.match(/^(\d+(?:\.\d+){0,5})\.?\s+\S/)?.[1]
    if (number) {
      const path = number.split('.')
      if (path.length === 1) {
        chapter = path[0]
        numberedSection = false
        letter = appendix = ''
        return 1
      }
      if (path[0] === chapter) return path.length
    }
    // IEEE headings often use I., A., 1) for successive levels.
    if (/^(?=[IVX])X{0,3}(?:IX|IV|V?I{0,3})\.\s+\S/.test(title)) {
      numberedSection = true
      chapter = letter = appendix = ''
      return 1
    }
    const appendixTitle = title.match(/^appendix(?:\s+([A-Z]))?(?:\b|$)/i)
    if (appendixTitle) {
      appendix = appendixTitle[1]?.toUpperCase() ?? ''
      numberedSection = false
      chapter = letter = ''
      return 1
    }
    const subsection = title.match(/^([A-Z])\.\s+\S/)?.[1]
    if (subsection && numberedSection) {
      letter = subsection
      return 2
    }
    if (letter && /^\d+\)\s+\S/.test(title)) return 3
    const appendixNumber = title.match(/^([A-Z])((?:\.\d+){1,5})\.?\s+\S/)
    if (appendixNumber?.[1] === appendix) return appendixNumber[2].split('.').length
    return declared[index]
  })
}
