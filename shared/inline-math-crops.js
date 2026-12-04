const maxImages = 4

function paddedBounds(items) {
  const x = Math.max(0,Math.min(...items.map(i => i.rect.x)) - .012)
  const y = Math.max(0,Math.min(...items.map(i => i.rect.y)) - .009)
  const right = Math.min(1,Math.max(...items.map(i => i.rect.x+i.rect.w)) + .012)
  const bottom = Math.min(1,Math.max(...items.map(i => i.rect.y+i.rect.h)) + .009)
  return {x,y,w:right-x,h:bottom-y}
}

const area = rect => rect.w*rect.h

// Split at empty gutters, choosing the largest reduction of unrelated pixels
// over the whole paragraph. Each side still contains all of its original runs.
function bestCut(group) {
  if (group.items.length < 2) return null
  let best
  for (const axis of ['x','y']) {
    const size = axis === 'x' ? 'w' : 'h'
    const items = [...group.items].sort((a,b) => a.rect[axis]-b.rect[axis])
    let end = items[0].rect[axis] + items[0].rect[size]
    for (let i=1;i<items.length;i++) {
      const r = items[i].rect
      if (r[axis]-end >= (axis === 'x' ? .035 : .065)) {
        const left=items.slice(0,i), right=items.slice(i)
        const a=paddedBounds(left), b=paddedBounds(right)
        const gain=area(group.rect)-area(a)-area(b)
        if (gain > Math.max(.003,area(group.rect)*.08) && (!best || gain>best.gain)) {
          best={gain,parts:[{page:group.page,items:left,rect:a},{page:group.page,items:right,rect:b}]}
        }
      }
      end = Math.max(end,r[axis]+r[size])
    }
  }
  return best
}

function chooseCrops(runs) {
  const byPage = new Map()
  for (const run of runs) {
    if (!byPage.has(run.page)) byPage.set(run.page,[])
    for (const rect of run.rects) byPage.get(run.page).push({rect,order:run.order})
  }
  if (!byPage.size || byPage.size>maxImages) return []
  const groups = [...byPage].map(([page,items]) => ({page,items,rect:paddedBounds(items)}))
  while (groups.length<maxImages) {
    let best, index
    for (const [i,group] of groups.entries()) {
      const cut=bestCut(group)
      if (cut && (!best || cut.gain>best.gain)) { best=cut; index=i }
    }
    if (!best) break
    groups.splice(index,1,...best.parts)
  }
  const order = g => Math.min(...g.items.map(i=>i.order))
  return groups.sort((a,b)=>a.page-b.page || order(a)-order(b) || a.rect.x-b.rect.x || a.rect.y-b.rect.y)
    .map(({page,rect})=>({page,rect}))
}

function focusRuns(source, runs, gaps) {
  const target=new Set(), aligned=[]
  // Scope a paid correction to source lines only when their *exact* text
  // occurs once. Repeated symbols and dehyphenated joins stay in full context.
  for(const run of runs) {
    const text=run.text?.trim()
    if(!text)continue
    const start=source.indexOf(text)
    if(start<0||source.indexOf(text,start+1)>=0)continue
    aligned.push({start,end:start+text.length,run})
  }
  aligned.sort((a,b)=>a.start-b.start)
  for(const gap of gaps) {
    let at=gap.start
    for(const part of aligned) {
      if(part.end<=gap.start || part.start>=gap.end)continue
      if(part.start>at && source.slice(at,part.start).trim())return null
      target.add(part.run)
      at=Math.max(at,part.end)
    }
    if(at===gap.start || at<gap.end && source.slice(at,gap.end).trim())return null
  }
  // Include immediate same-column neighbors on the same page for ambiguous
  // glyphs at a line boundary. The model still receives exact target offsets.
  const expanded=new Set(target)
  for(const run of target) {
    const box=paddedBounds(run.rects.map(rect=>({rect})))
    for(const neighbor of [runs[run.order-1],runs[run.order+1]]) {
      if(!neighbor || neighbor.page!==run.page)continue
      if(neighbor.rects.some(r => r.x < box.x+box.w+.02 && r.x+r.w > box.x-.02 &&
          r.y < box.y+box.h+.02 && r.y+r.h > box.y-.02))expanded.add(neighbor)
    }
  }
  return [...expanded]
}

export function paragraphCropPlan(content,block,focusRecord) {
  const ids = new Set([block.id,...block.sourceIds??[]]), runs=[]
  const pages = new Set(), found = new Set()
  const validRect=r=>r && [r.x,r.y,r.w,r.h].every(Number.isFinite) && r.w>0 && r.h>0 && r.x<1 && r.y<1 && r.x+r.w>0 && r.y+r.h>0
  for (const page of content?.pages ?? []) {
    const blocks=page.sourceBlocks ?? page.visionSourceBlocks ?? page.blocks ?? []
    for(const b of blocks) {
      if(!ids.has(b.id))continue
      pages.add(page.n)
      const rects=b.sourceRects?.length&&b.sourceRects.every(validRect) ? b.sourceRects : [b.sourceRect??b.rect]
      if(!rects.every(validRect))return {locations:[]}
      found.add(b.id)
      runs.push({page:page.n,text:b.text,rects,order:runs.length})
    }
  }
  if(pages.size>maxImages || block.sourceIds?.some(id=>!found.has(id)))return {locations:[]}
  const gaps=focusRecord?.gaps
  if(focusRecord?.source===block.text && !focusRecord.legacyPending && gaps?.length &&
      gaps.every(g=>g.hint===undefined && Number.isInteger(g.start) && Number.isInteger(g.end) && g.start>=0 && g.start<g.end && g.end<=block.text.length)) {
    const target=focusRuns(block.text,runs,gaps)
    if(target?.length && target.length<runs.length) {
      return {locations:chooseCrops(target),targets:gaps.map(({start,end})=>({start,end}))}
    }
  }
  return {locations:chooseCrops(runs)}
}
