// Presentation-only Markdown for answers. Raw HTML remains text. Every
// in-document jump resolves through this answer's local evidence map.
import React from 'react'
import { inlineMathMarkup } from '../shared/inline-math.js'
import { citationPattern, compactCitationPages } from './chat-evidence.js'
import { copyText } from './util.js'
import { IconCheck, IconCopy } from './icons.jsx'

const h = React.createElement
const fallback = (_, label) => label

// Reuse the reader's restricted KaTeX → MathML pipeline. Incomplete or
// unsupported notation stays visible. No model-provided markup is inserted.
const Formula = React.memo(function Formula({ raw, display }) {
  const width = raw.startsWith('$') && !display ? 1 : 2
  const latex = raw.slice(width, -width).trim()
  if (!latex) return raw
  try {
    const markup = inlineMathMarkup((display ? '\\displaystyle ' : '') + latex)
    return <span className={display ? 'dr-md-equation' : 'dr-md-inline-math'} title={latex}
      dangerouslySetInnerHTML={{ __html: markup }} />
  } catch {
    return raw
  }
})

function CodeBlock({ code, language, t }) {
  const [copied, setCopied] = React.useState(null)
  React.useEffect(() => {
    if (copied === null) return
    const timer = setTimeout(() => setCopied(null), 1800)
    return () => clearTimeout(timer)
  }, [copied])
  const label = copied === null ? t('ai.copyCode', 'Copy code')
    : copied ? t('common.copied', 'Copied') : t('ai.copyFailed', 'Copy failed')
  return <div className="dr-md-code">
    <div className="dr-md-code-head">
      <span>{language}</span>
      <button type="button" title={label} aria-live="polite" disabled={!code}
        onClick={async () => setCopied(await copyText(code))}>
        {copied ? <IconCheck size={13} /> : <IconCopy size={13} />}{label}
      </button>
    </div>
    <pre><code>{code}</code></pre>
  </div>
}

function citationNodes(token, { byId, onCitation, t }, key) {
  if (!onCitation || !byId.size) return token
  const ids = token.match(/S\d+/gi)
  if (!ids.some(id => byId.has(id.toUpperCase()))) return token
  return ids.map((id, index) => {
    const citation = byId.get(id.toUpperCase())
    if (!citation) return '[' + id + ']'
    const label = citation.page ? 'P' + citation.page : citation.id
    const title = [label, citation.section, citation.text?.slice(0, 220)].filter(Boolean).join(' · ')
    return <button type="button" className="dr-md-citation" key={key + '-' + index}
      data-source-id={citation.id} title={title}
      aria-label={t('ai.openCitation', 'View source') + ' ' + label + ' · ' + citation.id}
      onClick={() => onCitation(citation)}>[{label}]</button>
  })
}

// Protect literal content before processing emphasis, references and table
// separators. Restrict $...$ so adjacent currency amounts stay as prose.
const literals = /``[^`]*``|`[^`]*`|\\\$|\$\$[^$]+\$\$|\$(?![\s$])[^$]+(?<![\s\\])\$(?!\d)|\\\(.{1,2000}?\\\)|\\\[.{1,2000}?\\\]/
const inlinePattern = new RegExp([
  literals.source, /\[[^\[\]]+\]\([^)]+\)/.source,
  /\*\*|\*/.source, citationPattern.source,
].join('|'), 'gi')

function renderInline(text, ctx) {
  let nodes = [], emphasis = null
  let cursor = 0
  for (const match of text.matchAll(inlinePattern)) {
    const token = match[0], key = match.index
    if (key > cursor) nodes.push(text.slice(cursor, key))
    if (token.startsWith('`')) {
      const width = token.startsWith('``') ? 2 : 1
      nodes.push(<code key={key}>{token.slice(width, -width)}</code>)
    } else if (token === '\\$') nodes.push('$')
    else if (token.startsWith('$') || token.startsWith('\\')) {
      const display = token.startsWith('$$') || token.startsWith('\\[')
      nodes.push(<Formula key={key} display={display} raw={token} />)
    } else if (token.startsWith('*')) {
      // A '*' inside code or math must never terminate emphasis and expose
      // literal references. Unmatched markers stay visible during streaming.
      if (!emphasis) {
        emphasis = { token, key, before: nodes }
        nodes = []
      } else if (token === emphasis.token && nodes.length) {
        const formatted = h(token === '**' ? 'strong' : 'em', { key: emphasis.key }, nodes)
        nodes = emphasis.before
        nodes.push(formatted)
        emphasis = null
      } else nodes.push(token)
    } else if (token.endsWith(')')) {
      const split = token.indexOf('](')
      const label = token.slice(1, split), url = token.slice(split + 2, -1)
      nodes.push(/^https?:\/\//i.test(url)
        ? <a key={key} href={url} target="_blank" rel="noreferrer noopener">{label}</a> : label)
    } else nodes.push(citationNodes(token, ctx, key))
    cursor = key + token.length
  }
  if (cursor < text.length) nodes.push(text.slice(cursor))
  return emphasis ? emphasis.before.concat(emphasis.token, nodes) : nodes
}

const cellPattern = new RegExp([literals.source, /\\\||\|/.source].join('|'), 'g')
function tableCells(line) {
  const cells = []
  let cell = '', cursor = 0
  for (const match of line.matchAll(cellPattern)) {
    const token = match[0]
    cell += line.slice(cursor, match.index)
    if (token === '|') {
      if (cells.length || cell.trim() || cursor) cells.push(cell.trim())
      cell = ''
    } else cell += token === '\\|' ? '|' : token
    cursor = match.index + token.length
  }
  cell += line.slice(cursor)
  if (cell.trim()) cells.push(cell.trim())
  return cells
}

function tableAt(lines, start, ctx) {
  const divider = lines[start + 1]
  if (!lines[start].includes('|') || !divider?.includes('|') || !/^[\s|:-]+$/.test(divider)) return
  const columns = tableCells(divider)
  if (!columns.length || !columns.every(cell => /^:?-{2,}:?$/.test(cell))) return
  const headers = tableCells(lines[start])
  if (headers.length !== columns.length) return
  const align = columns.map(cell => cell.endsWith(':') ? cell.startsWith(':') ? 'center' : 'right' : 'left')
  const row = (cells, tag) => cells.map((cell, i) => h(tag, { key: i, style: { textAlign: align[i] } }, renderInline(cell, ctx)))
  const rows = []
  let next = start + 2
  while (lines[next]?.includes('|')) {
    const cells = tableCells(lines[next])
    if (cells.length !== columns.length) break
    rows.push(<tr key={next}>{row(cells, 'td')}</tr>)
    next++
  }
  return { next, element: <div key={start} className="dr-md-table">
    <table><thead><tr>{row(headers, 'th')}</tr></thead><tbody>{rows}</tbody></table>
  </div> }
}

function displayAt(lines, start) {
  const first = lines[start].trimStart()
  const end = first.startsWith('$$') ? '$$' : first.startsWith('\\[') ? '\\]' : null
  if (!end) return
  let raw = first.slice(0, 2), line = first.slice(2), next = start + 1
  while (true) {
    const close = line.indexOf(end)
    if (close >= 0) return { raw: raw + line.slice(0, close + 2), rest: line.slice(close + 2).trim(), next }
    raw += line
    if (!lines[next]?.trim() || raw.length > 2000) return
    line = '\n' + lines[next++]
  }
}

export function Markdown({ text, className = '', citations, onCitation, t = fallback }) {
  const source = String(text ?? '')
  if (!source.trim()) return null
  const byId = new Map()
  for (const item of Array.isArray(citations) ? citations : []) {
    if (item?.blockId && /^S\d+$/i.test(item.id)) byId.set(item.id.toUpperCase(), item)
  }
  const ctx = { byId, onCitation, t }
  const lines = (onCitation ? compactCitationPages(source, byId) : source).replace(/\r\n?/g, '\n').split('\n')
  const blocks = []
  let paragraph = []
  function flush() {
    if (!paragraph.length) return
    blocks.push(<p key={'p' + blocks.length}>{renderInline(paragraph.join(' '), ctx)}</p>)
    paragraph = []
  }
  const list = /^\s*(?:([-*+])|(\d+)[.)])\s+(.*)$/
  for (let i = 0; i < lines.length;) {
    const line = lines[i].trimEnd()
    const fence = /^\s*(`{3,}|~{3,})\s*(\S*)/.exec(line)
    const heading = /^(#{1,6})\s+(.*)$/.exec(line)
    const item = list.exec(line)
    const table = !fence && tableAt(lines, i, ctx)
    const display = !fence && displayAt(lines, i)
    if (line && !fence && !heading && !item && !table && !display && !line.startsWith('>')) {
      paragraph.push(line)
      i++
      continue
    }
    flush()
    const key = i++
    if (fence) {
      const code = []
      while (i < lines.length) {
        const next = lines[i++]
        const end = next.trim()
        if (end.startsWith(fence[1]) && /^(?:`+|~+)$/.test(end)) break
        code.push(next)
      }
      blocks.push(<CodeBlock key={key} code={code.join('\n')} language={fence[2]} t={t} />)
    } else if (display) {
      blocks.push(<Formula key={key} raw={display.raw} display />)
      if (display.rest) blocks.push(<p key={'r' + key}>{renderInline(display.rest, ctx)}</p>)
      i = display.next
    } else if (table) {
      blocks.push(table.element)
      i = table.next
    } else if (heading) {
      blocks.push(h('h' + heading[1].length, { key }, renderInline(heading[2], ctx)))
    } else if (item) {
      const ordered = Boolean(item[2])
      const items = [<li key={key}>{renderInline(item[3], ctx)}</li>]
      let next
      while (i < lines.length && (next = list.exec(lines[i])) && Boolean(next[2]) === ordered) {
        items.push(<li key={i++}>{renderInline(next[3], ctx)}</li>)
      }
      blocks.push(h(ordered ? 'ol' : 'ul', { key, start: ordered ? Number(item[2]) : undefined }, items))
    } else if (line.startsWith('>')) {
      const quotes = [line]
      while (lines[i]?.startsWith('>')) quotes.push(lines[i++])
      blocks.push(<blockquote key={key}>{quotes.map((quote, n) =>
        <p key={n}>{renderInline(quote.replace(/^>\s?/, ''), ctx)}</p>)}</blockquote>)
    }
  }
  flush()
  return <div className={('dr-md dr-md-content ' + className).trim()}>{blocks}</div>
}

/** Strip Markdown syntax to a plain-text preview. */
export function markdownToPlain(text, maxLength = 240) {
  const plain = String(text ?? '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[*_#>~-]{1,3}/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return plain.length > maxLength ? `${plain.slice(0, maxLength)}…` : plain
}
