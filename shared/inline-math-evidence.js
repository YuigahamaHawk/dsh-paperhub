// Inspect only the MathML emitted by our own KaTeX renderer. Its token boundaries
// distinguish e.g. the number 20 from 2 and retain fraction/script roles.
const entities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }
const letters = /[A-Za-z\p{Script=Greek}]/gu
const operators = /[=<>≤≥≠≈∈∉⊂⊃⊆⊇+−×÷±∓∑∏∫]/gu
const normalized = value => value.normalize('NFKC').replace(/-/g, '−').replace(/\s|[\u2061-\u2064]/gu, '')
const scripts = { sub: /[₀-₉₊₋₌₍₎ₐₑₒₓₔₕₖₗₘₙₚₛₜᵢⱼᵣᵤᵥ]+/gu, sup: /[⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻⁼⁽⁾ⁱⁿ]+/gu }

function slashOperand(children, index, direction) {
  const open = direction === 1 ? '(' : ')', close = direction === 1 ? ')' : '('
  if (children[index] === open) {
    let depth = 1, cursor = index + direction
    while (cursor >= 0 && cursor < children.length) {
      if (children[cursor] === open) depth++
      if (children[cursor] === close && --depth === 0) {
        return {value:children.slice(Math.min(index,cursor)+1,Math.max(index,cursor)).join(''),outside:children[cursor+direction]}
      }
      cursor += direction
    }
    return null
  }
  return children[index] && {value:children[index],outside:children[index+direction]}
}

function inspect(markup) {
  const features = { numbers: [], variables: [], operators: [], roles: [] }
  const stack = []
  for (const match of markup.matchAll(/<(\/?)([\w:-]+)\b([^>]*)>|([^<]+)/g)) {
    const [, closing, tag, attributes, literal] = match
    if (literal) {
      const text = normalized(literal.replace(/&(amp|lt|gt|quot|apos);/g, (_, name) => entities[name]))
      const node = stack.at(-1)
      if (node) node.text += text
      if (node?.tag === 'mn') features.numbers.push(...text.match(/\d+(?:\.\d+)?/g) ?? [])
      features.variables.push(...text.match(letters) ?? [])
      features.operators.push(...text.match(operators) ?? [])
    } else if (!closing) {
      if (!attributes.endsWith('/')) stack.push({tag, text: '', children: []})
    } else {
      const node = stack.pop()
      if (!node) continue
      const c = node.children
      if (tag === 'mfrac') features.roles.push(['fraction', c[0], c[1]])
      if (['msub','msubsup','munder','munderover'].includes(tag)) features.roles.push(['sub', c[0], c[1]])
      if (['msup','msubsup','mover','munderover'].includes(tag)) features.roles.push(['sup', c[0], c.at(-1)])
      // Only assign a slash when both operands have explicit outer boundaries.
      if (tag === 'mrow') for (let i=1;i<c.length-1;i++) {
        if (!/^[/⁄∕]$/.test(c[i])) continue
        const left=slashOperand(c,i-1,-1),right=slashOperand(c,i+1,1)
        const boundary=value=>value === undefined || /^[=+−<>≤≥≈≠,;()]$/.test(value)
        if(left && right && boundary(left.outside) && boundary(right.outside)) features.roles.push(['fraction',left.value,right.value])
      }
      const parent = stack.at(-1)
      if (parent) { parent.children.push(node.text); parent.text += node.text }
      else features.text = node.text
    }
  }
  return features
}

function requireTokens(expected, actual, description) {
  const remaining = new Map()
  for (const token of actual) remaining.set(token, (remaining.get(token) ?? 0) + 1)
  for (const token of expected) {
    if (!remaining.get(token)) throw new Error('A formula contradicts a visible source ' + description)
    remaining.set(token, remaining.get(token) - 1)
  }
}

export function verifyInlineEvidence(source, markup, render) {
  const candidate = inspect(markup)
  // Preserve positional Unicode before normalization collapses ₂ and ² to 2.
  const explicit = source.replace(scripts.sub, s => '_{' + s.normalize('NFKC') + '}')
    .replace(scripts.sup, s => '^{' + s.normalize('NFKC') + '}').normalize('NFKC')
  const texSource = /\\[a-zA-Z]+/.test(explicit)
  let structured
  if (texSource || /[_^/⁄∕]/u.test(explicit)) {
    try { structured = inspect(render(explicit.replace(/[⁄∕]/gu,'/'))) } catch { /* detached PDF glyphs may not form legal TeX */ }
  }
  // PDF extraction can spell an accent/large operator as text. Those names
  // are not native variable identifiers.
  const visible = explicit.replace(/\\[a-zA-Z]+|\b(?:sum|prod|int|hat|bar|sqrt)\b/gu, '').replace(/-/g,'−')
    .replace(/(?<=\d)\s*\.\s*(?=\d)/gu,'.')
  const native = texSource && structured
  const variables = native ? native.variables : visible.match(letters) ?? []
  const numbers = native ? native.numbers : visible.match(/\d+(?:\.\d+)?/g) ?? []
  requireTokens(numbers, candidate.numbers, 'number')
  requireTokens(variables, candidate.variables, 'variable')
  // The PDF can contain a flattened index, but a new variable name cannot
  // be supplied as a substitute for the source glyph.
  if (variables.length && (!texSource || structured)) {
    const alphabet = new Set(variables)
    if (candidate.variables.some(letter => !alphabet.has(letter))) throw new Error('A formula introduced a different source variable')
  }
  requireTokens(native ? native.operators : visible.match(operators) ?? [], candidate.operators, 'operator')
  if (structured) requireTokens(structured.roles.map(role=>JSON.stringify(role)), candidate.roles.map(role=>JSON.stringify(role)), 'fraction or script position')
  if (!texSource && /^\s*[A-Za-z\p{Script=Greek}]\s*[=+−×<>≤≥≠≈]\s*(?:[A-Za-z\p{Script=Greek}]|\d+(?:\.\d+)?)\s*$/u.test(visible)
      && normalized(visible) !== candidate.text) throw new Error('A formula contradicts the explicitly ordered source operands')
}
