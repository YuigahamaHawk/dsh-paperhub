const maxGrowthSteps = 4
const maxCanvasWidth = 2400
const growthPoints = fontSize => Math.max(2, fontSize * .6)

// Persist only masks the renderer can reach, including every edge-growth
// attempt. The margin covers source-pixel rounding and the paint padding
// on a downsampled 2400px-wide output (the reader renders PDFs at 3x).
export function reachableMaskBounds({ cropRect, fontSize = 10, pageWidth = 612, pageHeight = 792 }) {
  const pad = maxGrowthSteps * growthPoints(fontSize) + 4 * Math.max(1, pageWidth / maxCanvasWidth)
  const x = pad / pageWidth, y = pad / pageHeight
  return { left:cropRect.x - x, top:cropRect.y - y,
    right:cropRect.x + cropRect.w + x, bottom:cropRect.y + cropRect.h + y }
}

export function reachableMasks(block, masks) {
  const bounds = reachableMaskBounds(block)
  return masks.filter(r => r && r.x <= bounds.right && r.x + r.w >= bounds.left &&
    r.y <= bounds.bottom && r.y + r.h >= bounds.top)
}

const maskCache = new WeakMap()
const emptyMasks = []

// Older saved layouts contain the other glyphs on the entire page. Reuse
// their visible subset and its cache key for both the sidebar and the reader.
export function regionRenderInputs(block) {
  const cropRect = block.cropRect ?? block.rect
  const allMasks = block.exclusionRects ?? emptyMasks
  const geometry = JSON.stringify([block.page, cropRect, block.cropYBounds, block.numberRect, block.fontSize, block.pageWidth, block.pageHeight])
  const cached = maskCache.get(block)
  if (cached?.geometry === geometry && cached.allMasks === allMasks) return cached
  const masks = cropRect && allMasks.length ? reachableMasks({ ...block, cropRect }, allMasks) : allMasks
  const inputs = { geometry, allMasks, masks, key:geometry + '|' + JSON.stringify(masks) }
  maskCache.set(block, inputs)
  return inputs
}

// Crop after text ownership has been decided. Border ink means a stroke may
// have been cut by the approximate model rectangle: grow that side until the
// stroke ends, with a physical page-unit limit rather than a paper-specific
// offset. Independent prose/captions and other regions are masked first.
export function cropRegionCanvas(pageCanvas, initial, { masks = [], numberRect, cropYBounds, fontSize = 10, pageWidth = 612, pageHeight = 792 } = {}) {
  const draw = rect => {
    const sx = Math.max(0, Math.floor(rect.x * pageCanvas.width)), sy = Math.max(0, Math.floor(rect.y * pageCanvas.height))
    const sw = Math.min(pageCanvas.width - sx, Math.max(1, Math.ceil(rect.w * pageCanvas.width))), sh = Math.min(pageCanvas.height - sy, Math.max(1, Math.ceil(rect.h * pageCanvas.height)))
    const crop = document.createElement('canvas')
    crop.width = Math.max(1, Math.min(maxCanvasWidth, sw)); crop.height = Math.max(1, Math.round(sh * crop.width / sw))
    const context = crop.getContext('2d')
    if (!context) throw new Error('2D canvas unavailable')
    context.fillStyle = '#fff'; context.fillRect(0, 0, crop.width, crop.height)
    context.drawImage(pageCanvas, sx, sy, sw, sh, 0, 0, crop.width, crop.height)
    const scale = crop.width / sw
    for (const r of [...masks, ...(numberRect ? [numberRect] : [])]) {
      const pad = r === numberRect ? 3 : 1.5
      context.fillRect((r.x * pageCanvas.width - sx) * scale - pad, (r.y * pageCanvas.height - sy) * scale - pad, r.w * pageCanvas.width * scale + pad * 2, r.h * pageCanvas.height * scale + pad * 2)
    }
    return { crop, context }
  }
  const [topLimit, bottomLimit] = cropYBounds ?? [0, 1]
  const startY = Math.max(topLimit, initial.y)
  let rect = { ...initial, y:startY, h:Math.min(bottomLimit, initial.y + initial.h) - startY }, frame
  const stepX = growthPoints(fontSize) / pageWidth, stepY = growthPoints(fontSize) / pageHeight
  for (let attempt = 0; attempt <= maxGrowthSteps; attempt++) {
    frame = draw(rect)
    const {crop, context} = frame
    const w=crop.width,h=crop.height,data=context.getImageData(0,0,w,h).data
    const counts=[0,0,0,0]
    for(let x=0;x<w;x++)for(let d=0;d<2;d++) {
      for(const [side,y] of [[0,d],[1,h-1-d]]) { const at=(y*w+x)*4;if(data[at]<235||data[at+1]<235||data[at+2]<235)counts[side]++ }
    }
    for(let y=0;y<h;y++)for(let d=0;d<2;d++) {
      for(const [side,x] of [[2,d],[3,w-1-d]]) { const at=(y*w+x)*4;if(data[at]<235||data[at+1]<235||data[at+2]<235)counts[side]++ }
    }
    const touch=counts.map(n=>n>2)
    if(!touch.some(Boolean)||attempt===maxGrowthSteps)break
    const right=rect.x+rect.w,bottom=rect.y+rect.h
    const x=Math.max(0,rect.x-(touch[2]?stepX:0)), y=Math.max(topLimit,rect.y-(touch[0]?stepY:0))
    rect={x,y,w:Math.min(1,right+(touch[3]?stepX:0))-x,h:Math.min(bottomLimit,bottom+(touch[1]?stepY:0))-y}
  }
  return frame
}
