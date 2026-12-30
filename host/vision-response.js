// Decode the *finished* vision wire format only. Never evaluate fragments,
// fill in missing regions, infer the page, or trim off a broken container.
function invalid(issue, retry = false) {
  const error = new Error('The visual model did not return a valid layout object; retry this page.')
  throw Object.assign(error, {code:'vision-invalid', visionIssue:issue, retryFormat:retry})
}

// Tokenize outside JSON strings. In references ONLY, 2-4 is the documented
// inclusive range "2-4" with missing quotes. It is never arithmetic. Leave all
// bounds, expansion limits and ownership checks to the normal wire validator.
function normalize(source) {
  const tokens = /"(?:[^"\\]|\\.)*"|\d+(?:\s*[-–]\s*\d+)?|[^\s]/gu
  let previous = '', key = '', refs = false, cursor = 0, text = ''
  let ranges = 0, commas = 0, balanced = true, ended = false
  const stack = []
  for (const match of source.matchAll(tokens)) {
    const token = match[0], pos = match.index
    if (ended || token === '"') balanced = false
    if (token === '[' || token === '{') stack.push(token === '[' ? ']' : '}')
    if ((token === ']' || token === '}') && stack.pop() !== token) balanced = false
    if (!stack.length) ended = true
    if (token === '[') {
      refs = previous === ':' && (key === '"ids"' || key === '"candidateIds"')
    } else if (token === ']' || token === '{' || token === '}') {
      refs = false
    } else if (refs && (previous === '[' || previous === ',') && /^\d/.test(token)) {
      const range = /^(\d+)\s*[-–]\s*(\d+)$/.exec(token)
      if (range) {
        text += source.slice(cursor,pos) + '"' + range[1] + '-' + range[2] + '"'
        cursor = pos + token.length
        ranges++
      }
    }
    if (token === ':') key = previous
    if (token === ',' && previous !== ',' && previous !== '[' && previous !== '{' && /^\s*[}\]]/.test(source.slice(pos+1))) {
      text += source.slice(cursor,pos)
      cursor = pos+1
      commas++
    }
    previous = token
  }
  return {text:text + source.slice(cursor), ranges, commas, complete:balanced && ended}
}

export function decodeVisionReply(source, page) {
  if (!source) invalid('empty')
  // Allow a short prose preface, but not multiple answers, an earlier broken
  // object, or an enclosing array cut off in transit.
  const first = source.search(/[[{]/)
  if (first < 0) invalid('non-json')
  source = source.slice(first)
  let value, ranges = 0, commas = 0
  try { value = JSON.parse(source) }
  catch {
    const clean = normalize(source)
    ranges = clean.ranges
    commas = clean.commas
    try { value = JSON.parse(clean.text) }
    catch {
      const complete = clean.complete
      const declared = /"page"\s*:\s*(\d+)\s*[,}]/.exec(source)
      invalid(complete ? 'syntax' : 'incomplete', complete && Number(declared?.[1]) === page &&
        /"(?:regions|textBlocks|candidateIds)"\s*:/.test(source))
    }
  }
  const wrapped = Array.isArray(value) || value && Object.hasOwn(value,'pages')
  if (wrapped) {
    const pages = Array.isArray(value) ? value : value.pages
    if (!Array.isArray(pages) || pages.length !== 1 || Number(pages[0]?.page) !== page ||
        (!Array.isArray(value) && Object.keys(value).length !== 1)) invalid('envelope')
    value = pages[0]
  }
  if ((ranges || commas || value?.page !== undefined) && Number(value?.page) !== page) invalid('wrong-page')
  if (!Array.isArray(value?.regions)) invalid('missing-regions', Number(value?.page) === page && Array.isArray(value?.textBlocks))
  return {value,ranges,commas}
}
