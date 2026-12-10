import { unionRects } from './pdf-geometry.js'

// The image operators paint a unit square through the current PDF transform.
// Form XObjects can nest their own transforms, even for two adjacent subfigures.
export function embeddedImageRects(operators, viewport, pdfjs) {
  const { OPS, Util } = pdfjs
  const stack = [viewport.transform]
  const boxes = []
  for (let i = 0; i < operators.fnArray.length; i++) {
    const kind = operators.fnArray[i], args = operators.argsArray[i]
    const matrix = stack[stack.length - 1]
    if (kind === OPS.save || kind === OPS.paintFormXObjectBegin) {
      stack.push(kind === OPS.paintFormXObjectBegin && args?.[0] ? Util.transform(matrix, args[0]) : matrix)
    } else if (kind === OPS.restore || kind === OPS.paintFormXObjectEnd) {
      if (stack.length > 1) stack.pop()
    } else if (kind === OPS.transform) {
      stack[stack.length - 1] = Util.transform(matrix, args)
    } else if (kind === OPS.paintImageXObject || kind === OPS.paintInlineImageXObject) {
      const [a,b,c,d,e,f] = matrix
      const x = Math.max(0, Math.min(e, e+a, e+c, e+a+c) / viewport.width)
      const y = Math.max(0, Math.min(f, f+b, f+d, f+b+d) / viewport.height)
      const w = Math.min(1, Math.max(e, e+a, e+c, e+a+c) / viewport.width) - x
      const h = Math.min(1, Math.max(f, f+b, f+d, f+b+d) / viewport.height) - y
      if (w >= .05 && h >= .025 && w*h < .75) boxes.push({x,y,w,h})
    }
  }
  return boxes
}

const figureStart = /^\s*(?:fig(?:ure)?\.?|图)\s*\d+/iu
const panelLabels = /^(?:\s*[([][a-z0-9][)\]]\s*)+$/iu

// Only apply this path to mixed pages where a guessed full-width crop would
// discard prose. Keep original blocks if a bitmap/caption cannot be confirmed.
export function mixedPageFigures(blocks, source, images, page, isCaption) {
  const captions = source.filter(line => figureStart.test(line.text) && isCaption(line) && line.sourceRect)
  const rows = []
  for (const line of captions) {
    const block = blocks.find(b => b.text?.includes(line.text) && (line.id === b.id || line.id.startsWith(b.id+'l')))
    if (!block || rows.some(row => row.block === block)) continue
    const prefix = block.text.slice(0,block.text.indexOf(line.text)).trim()
    if (prefix && !panelLabels.test(prefix)) continue
    rows.push({line,block,images:[]})
  }
  for (const box of images) {
    const cx = box.x + box.w/2
    const below = rows.filter(({line}) => {
      const r = line.sourceRect
      return cx >= r.x-.035 && cx <= r.x+r.w+.035 && r.y >= box.y+box.h-.006 && r.y-box.y-box.h < .12
    }).sort((a,b) => a.line.sourceRect.y-b.line.sourceRect.y)
    if (below[0]) below[0].images.push(box)
  }
  const replacements = new Map()
  for (const {line,block,images:parts} of rows) {
    if (!parts.length) continue
    const image = unionRects(parts)
    const capTop = line.sourceRect.y
    const inColumn = source.filter(other => {
      const r = other.sourceRect
      return r && other.id !== line.id && r.x+r.w > image.x && r.x < image.x+image.w &&
        r.y >= image.y && r.y < capTop-.002
    })
    // Preserve printed subpanel labels. A sentence or a different caption in
    // the bounding box means the grouping cannot be established from bitmaps.
    if (inColumn.some(other => other.text?.length > 42 || figureStart.test(other.text))) continue
    const rect = unionRects([...parts, ...inColumn.filter(other => panelLabels.test(other.text)).map(other => other.sourceRect)])
    const label = {...block, kind:'caption', text:block.text.slice(block.text.indexOf(line.text))}
    const figure = {id:line.id+'-image', kind:'figure', text:'', page, rect}
    replacements.set(block,[figure,label])
  }
  const unresolved = blocks.find(block => !replacements.has(block) &&
    (figureStart.test(block.text) && isCaption(block) || captions.some(line => block.text?.includes(line.text))))
  return {
    blocks:blocks.flatMap(block => replacements.get(block) ?? [block === unresolved ? {...block,originalFigurePage:true} : block]),
    count:replacements.size,
  }
}
