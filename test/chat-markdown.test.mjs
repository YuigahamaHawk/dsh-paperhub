import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { transform } from 'esbuild'
import * as math from '../shared/inline-math.js'
import * as evidence from '../client-src/chat-evidence.js'

// Inspect the component tree and handlers without a DOM, browser clipboard or a model.
let clipboard
const deps = {
  react: {
    createElement(tag, props, ...children) {
      if (typeof tag === 'function') return tag(props)
      return { tag, props: props ?? {}, children: children.flat(Infinity) }
    },
    memo: fn => fn, useState: value => [value, () => {}], useEffect: () => {},
  },
  '../shared/inline-math.js': math,
  './chat-evidence.js': evidence,
  './util.js': { copyText: async text => { clipboard = text; return true } },
  './icons.jsx': { IconCheck: 'check', IconCopy: 'copy' },
}
const source = await readFile(new URL('../client-src/markdown.jsx', import.meta.url), 'utf8')
const { code } = await transform(source, { loader: 'jsx', format: 'cjs', target: 'node20' })
const module = { exports: {} }
new Function('require', 'module', 'exports', code)(id => deps[id], module, module.exports)
const { Markdown } = module.exports
const text = el => el?.children ? el.children.map(text).join('') : String(el ?? '')
const find = (el, tag) => el?.tag === tag ? [el] : (el?.children ?? []).flatMap(child => find(child, tag))
const citations = [
  { id: 'S1', page: 12, blockId: 'p12', text: 'Baseline performance' },
  { id: 'S2', section: 'Results', blockId: 'result', text: 'A large improvement' },
]

test('clickable references are bound to this answer, including adjacent, grouped and partially invalid citations', () => {
  const seen = []
  const el = Markdown({
    text: '## Results [S1][S2]\n\n**evidence [s1，S99]** and [S404] [P12].',
    citations, onCitation: value => seen.push(value),
  })
  const buttons = find(el, 'button')
  assert.deepEqual(buttons.map(text), ['[P12]', '[S2]', '[P12]'])
  assert.match(buttons[1].props.title, /Results.*improvement/)
  assert.match(text(el), /\[S99\].*\[S404\]/)
  for (const b of buttons) b.props.onClick()
  assert.deepEqual(seen, [citations[0], citations[1], citations[0]])
  assert.equal(text(Markdown({ text: '[S1]', citations })), '[S1]')
  assert.equal(find(Markdown({ text: '[S1]', onCitation() {} }), 'button').length, 0)
})

test('page text on either side of a verified source becomes a single clickable label', () => {
  const seen = []
  const el = Markdown({ text:'A（P12）[S1] and B [S1] (P12). See (P13) [S1] or `（P12）[S1]`.',
    citations, onCitation:source => seen.push(source) })
  assert.equal(text(el), 'A[P12] and B [P12]. See (P13) [P12] or （P12）[S1].')
  const buttons = find(el, 'button')
  assert.equal(buttons.length, 3)
  for (const button of buttons) button.props.onClick()
  assert.deepEqual(seen, [citations[0],citations[0],citations[0]])
})

test('quoted source tags remain literals in code, HTTP links and formulae, and copying code preserves indentation', async () => {
  const code = '  const ref = "[S1]"\n  <script>alert("not HTML")</script>'
  const input = ['`[S2]`', '[S1](https://example.org)', '$x_{[S1]}$', '\\(x+[S2]\\)', '```js', code, '```']
  const el = Markdown({ text: input.join('\n'), citations, onCitation() {} })
  assert.equal(find(el, 'a').length, 1)
  assert.equal(find(el, 'script').length, 0)
  const buttons = find(el, 'button')
  assert.equal(buttons.length, 1)
  assert.equal(text(buttons[0]), 'Copy code')
  await buttons[0].props.onClick()
  assert.equal(clipboard, code)
})

test('asterisks within formatted code and math cannot expose literal source labels', () => {
  const content = '**Results `n * [S1]` and $x * [S2]$ [S1]**\n\n*partial'
  const el = Markdown({ text: content, citations, onCitation() {} })
  assert.equal(find(el, 'strong').length, 1)
  assert.equal(text(find(el, 'code')[0]), 'n * [S1]')
  assert.equal(find(el, 'span').length, 1)
  assert.deepEqual(find(el, 'button').map(text), ['[P12]'])
  assert.match(text(el), /\*partial$/)
})

test('LaTeX uses bounded MathML, keeps dollar prices and unsafe or incomplete input as literal text', () => {
  const input = [
    'Cost $5 and $10. $x^2$ plus \\(\\alpha_i\\).',
    '\\[', '\\frac{a}{b}', '\\] [S1]', '$$y = 1$$',
    '$\\href{javascript:alert}{X}$ $\\badcommand{1}$',
    '<img src=x onerror=alert(1)> [bad](javascript:bad)',
  ]
  const el = Markdown({ text: input.join('\n'), citations, onCitation() {} })
  const markup = find(el, 'span').map(span => span.props.dangerouslySetInnerHTML?.__html)
  assert.equal(markup.length, 4)
  assert.ok(markup.every(html => html.includes('<math') && !html.includes('<annotation')))
  assert.match(markup[2], /<mfrac>/)
  assert.match(text(el), /Cost \$5 and \$10/)
  assert.match(text(el), /\\href/)
  assert.match(text(el), /\\badcommand/)
  assert.equal(find(el, 'a').length, 0)
  assert.equal(find(el, 'img').length, 0)
  assert.deepEqual(find(el, 'button').map(text), ['[P12]'])
  assert.equal(text(Markdown({ text: '$$unfinished' })), '$$unfinished')
})

test('pipe tables support alignment, inline formatting, escaped pipes, code and citations', () => {
  const el = Markdown({ text: [
    '| Metric | Value | Source |', '| :--- | ---: | :---: |',
    '| **A** \\| B | `a|b` | [S1] |',
    '| C | $|z|$ | [S2] |',
    '', '3. text after table',
  ].join('\n'), citations, onCitation() {} })
  assert.equal(find(el, 'table').length, 1)
  assert.equal(find(el, 'th').length, 3)
  const cells = find(el, 'td')
  assert.equal(cells.length, 6)
  assert.equal(text(cells[0]), 'A | B')
  assert.equal(text(cells[1]), 'a|b')
  assert.equal(cells[1].props.style.textAlign, 'right')
  assert.deepEqual(find(el, 'button').map(text), ['[P12]', '[S2]'])
  assert.equal(find(el, 'ol')[0].props.start, 3)
})
