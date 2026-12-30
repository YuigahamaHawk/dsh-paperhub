// Export helpers: reading notes, AI summary, document text and the original file.
import { downloadFile } from './util.js'
import { answerEvidence, savedSummary } from './chat-evidence.js'
import { mathTokenIssue, protectInlineMath, translatedMathSegments } from '../shared/inline-math.js'
import { isTranslatable } from '../shared/translation-blocks.js'
import { tableReadingOrder } from '../shared/media-index.js'
import { readingContent } from './reading-flow.js'
import { alignedListRows, listMarkdown } from './reading-list.js'

function sanitizeFilename(name) {
  return String(name ?? 'document').replace(/[\\/:*?"<>|]+/g, '_').slice(0, 120)
}

function htmlToText(html) {
  try {
    const doc = new DOMParser().parseFromString(String(html), 'text/html')
    return doc.body.textContent ?? ''
  } catch {
    return String(html).replace(/<[^>]+>/g, '')
  }
}

/** Convert stored reading blocks to Markdown. */
export function contentToMarkdown(content, { translate, inlineEntries } = {}) {
  if (content === null || typeof content !== 'object') return ''
  content = readingContent(content)
  const lines = []
  const blocks = Array.isArray(content.blocks) ? content.blocks : Array.isArray(content.pages) ? tableReadingOrder(content.pages).flatMap((page) => (Array.isArray(page.blocks) ? page.blocks : [])) : []
  for (const block of blocks) {
    if (block === null || typeof block !== 'object') continue
    const record = inlineEntries?.[block.id]?.record
    const math = record?.enabled && record.maths && record.source === block.text ? record : null
    const original = typeof block.text === 'string' && block.text !== '' ? block.text : htmlToText(block.html ?? '')
    const source = math ? inlineMarkdown(math.segments) : original
    const text = listMarkdown(source, math ? alignedListRows(block.listRows,source) : block.listRows)
    if (text.trim() === '') continue
    if (block.kind === 'heading') {
      const level = Math.min(6, Math.max(1, Number(block.level) || 2))
      lines.push(`${'#'.repeat(level)} ${text.replace(/\s+/g, ' ').trim()}`, '')
    } else if (block.kind === 'code') {
      lines.push('```', text, '```', '')
    } else if (block.kind === 'quote') {
      lines.push(text.split('\n').map((line) => `> ${line}`).join('\n'), '')
    } else if (block.kind === 'list' && block.html) {
      lines.push(htmlToText(block.html ?? '').trim(), '')
    } else {
      lines.push(text, '')
    }
    if (translate?.enabled && isTranslatable(block)) {
      const entry = translate.get(block.id)
      const source = math ? protectInlineMath(math) : block.text
      if (entry?.status !== 'done' || (entry.source && entry.source !== source) || !entry.text?.trim() || (math && mathTokenIssue(source, entry.text))) continue
      const segments = math ? translatedMathSegments(entry.text, math) : null
      const translated = segments ? inlineMarkdown(segments) : entry.text.trim()
      lines.push(listMarkdown(translated,alignedListRows(block.listRows,translated)), '')
    }
  }
  return lines.join('\n')
}

function inlineMarkdown(segments) {
  return segments.map(segment => segment.type === 'math' ? '$' + segment.latex + '$' : segment.text).join('')
}

/** Reading notes as Markdown (summary + annotations with notes). */
export function notesToMarkdown({ doc, annotations = [], aux = {} }) {
  const lines = [`# ${doc?.title ?? 'Untitled'} — 读书笔记`, '']
  if (typeof doc?.author === 'string' && doc.author !== '') lines.push(`作者：${doc.author}`, '')
  if (typeof doc?.progress?.percent === 'number') lines.push(`阅读进度：${Math.round(doc.progress.percent * 100)}%`, '')
  if (typeof aux?.summary === 'string' && aux.summary.trim() !== '') lines.push('## AI 摘要', '', answerEvidence(aux.summary.trim(), aux.summaryCitations).text, '')
  const answers = annotations.filter(ann => ann.target?.kind === 'chat')
  if (answers.length) {
    lines.push(`## AI 笔记（${answers.length}）`, '')
    for (const ann of answers) {
      lines.push('### ' + String(ann.text || 'AI 助手').replace(/\s+/g, ' '), '', ann.note || '', '')
    }
  }
  const grouped = new Map()
  for (const ann of annotations) {
    if (ann.target?.kind === 'chat') continue
    const key = ann.color ?? 'yellow'
    if (!grouped.has(key)) grouped.set(key, [])
    grouped.get(key).push(ann)
  }
  if (annotations.length === 0) {
    lines.push('_还没有高亮或批注。_')
  } else if (grouped.size) {
    lines.push(`## 批注（${annotations.length - answers.length}）`, '')
    const colorLabels = { yellow: '黄色', green: '绿色', blue: '蓝色', pink: '粉色', purple: '紫色' }
    for (const [color, list] of grouped) {
      lines.push(`### ${colorLabels[color] ?? color}`, '')
      for (const ann of list) {
        lines.push(`- ${String(ann.text ?? '').trim()}`)
        if (typeof ann.note === 'string' && ann.note.trim() !== '') lines.push(`  - 批注：${ann.note.trim()}`)
        if (ann.target?.kind === 'pdf' && Number.isInteger(ann.target.page) && ann.target.page > 0) lines.push(`  - 位置：第 ${ann.target.page} 页`)
      }
      lines.push('')
    }
  }
  return lines.join('\n')
}

/** Download the reading notes of one document. */
export function exportNotes({ doc, annotations, aux, t }) {
  const markdown = notesToMarkdown({ doc, annotations, aux })
  downloadFile(`${sanitizeFilename(doc?.title)}-notes.md`, markdown, 'text/markdown;charset=utf-8')
  t?.('toast.exported', 'File exported')
}

export function summaryToMarkdown({ doc, aux }) {
  const summary = savedSummary(aux)
  if (!summary) return ''
  return `# ${doc?.title ?? 'Untitled'} — AI 摘要\n\n${answerEvidence(summary, aux.summaryCitations).text}\n`
}

/** Download the AI summary of one document, never a placeholder. */
export function exportSummary({ doc, aux }) {
  const markdown = summaryToMarkdown({ doc, aux })
  if (!markdown) return false
  downloadFile(`${sanitizeFilename(doc?.title)}-summary.md`, markdown, 'text/markdown;charset=utf-8')
  return true
}

/** Download the document text as Markdown. */
export function exportText({ doc, content, translate, inlineEntries }) {
  const body = contentToMarkdown(content, { translate, inlineEntries })
  downloadFile(`${sanitizeFilename(doc?.title)}.md`, `# ${doc?.title ?? 'Untitled'}\n\n${body}\n`, 'text/markdown;charset=utf-8')
}

/** Download the original PDF/EPUB file. */
export async function exportOriginal({ api, doc }) {
  const response = await fetch(api.fileUrl(doc.id, 'original'))
  if (!response.ok) throw new Error(`下载失败（HTTP ${response.status}）`)
  const blob = await response.blob()
  const extension = doc.format === 'epub' ? 'epub' : 'pdf'
  downloadFile(`${sanitizeFilename(doc.title)}.${extension}`, blob, blob.type || 'application/octet-stream')
}

/** Export every document's notes into one Markdown file. */
export async function exportAllNotes({ docs, t, readAnnotations, readAux }) {
  const sections = []
  for (const doc of docs ?? []) {
    try {
      const [annotations, aux] = await Promise.all([readAnnotations(doc.id), readAux(doc.id)])
      if ((annotations?.length ?? 0) === 0 && (aux?.summary ?? '') === '') continue
      sections.push(notesToMarkdown({ doc, annotations: annotations ?? [], aux: aux ?? {} }))
    } catch (error) {
      throw new Error(t('settings.data.exportAll.failed', 'Could not read “{title}”: {message}', { title: doc.title, message: error.message }))
    }
  }
  const markdown = `# 阅读器 · 全部读书笔记\n\n生成时间：${new Date().toLocaleString()}\n\n${sections.join('\n\n---\n\n') || '_还没有任何笔记或 AI 摘要。_'}\n`
  downloadFile('reader-all-notes.md', markdown, 'text/markdown;charset=utf-8')
  return sections.length
}
