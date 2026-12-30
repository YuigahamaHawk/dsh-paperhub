import {validateInlineMath} from './inline-math.js'
import { readInlineRecord, combineInlineRecords } from './inline-math-record.js'

const canonical=value=>String(value??'').normalize('NFKC').replace(/\s|\u00ad/g,'')
/** Only replace math uniquely delimited by the parser's unchanged surrounding prose. */
export function parserInlineMath(source,content,parserVersion='unknown',{keepUnresolved=false}={}){
  if(!Array.isArray(content))return null
  const spans=[]
  for(const item of content){
    if(!['text','equation_inline'].includes(item?.type)||typeof item.content!=='string')return null
    if(item.type==='equation_inline'&&spans.at(-1)?.type==='equation_inline')spans.at(-1).content+='\\,'+item.content
    else spans.push({...item})
  }
  let searchable='',offset=0;const starts=[],ends=[]
  for(const char of source){for(const unit of canonical(char)){searchable+=unit;for(let i=0;i<unit.length;i++){starts.push(offset);ends.push(offset+char.length)}}offset+=char.length}
  const located=[],unlocated=[]
  for(let i=0;i<spans.length;i++){
    if(spans[i].type!=='equation_inline')continue
    const hint={index:i,latex:spans[i].content}
    const before=canonical(spans[i-1]?.type==='text'?spans[i-1].content:'').slice(-96),after=canonical(spans[i+1]?.type==='text'?spans[i+1].content:'').slice(0,96)
    if(before.length+after.length<12){unlocated.push(hint);continue}
    const from=[]
    if(before){for(let at=searchable.indexOf(before);at>=0&&from.length<40;at=searchable.indexOf(before,at+1))from.push(at+before.length)}
    else if(i===0)from.push(0)
    const matches=[]
    for(const start of from){
      const finish=[]
      if(after){for(let at=searchable.indexOf(after,start+1);at>=0&&at-start<=240&&finish.length<40;at=searchable.indexOf(after,at+1))finish.push(at)}
      else if(i===spans.length-1&&searchable.length-start<=240)finish.push(searchable.length)
      for(const end of finish)if(end>start&&starts[start]!==undefined&&ends[end-1]!==undefined)matches.push({start:starts[start],end:ends[end-1]})
    }
    if(matches.length===1)located.push({...matches[0],...hint})
    else unlocated.push(hint)
  }
  const gaps = unlocated.map(hint => {
    const start=located.findLast(item => item.index < hint.index)?.end ?? 0
    const end=located.find(item => item.index > hint.index)?.start ?? source.length
    return {start:start<end?start:0,end:start<end?end:source.length,hint:hint.latex}
  })
  located.sort((a,b)=>a.start-b.start)
  const segments=[];let at=0
  for(const item of located){
    if(item.start<at){gaps.push({start:item.start,end:item.end});continue}
    const math={type:'math',source:source.slice(item.start,item.end),latex:item.latex,alignment:'unique-prose-context'}
    try{validateInlineMath({segments:[math]},math.source,{sourceAlignedParser:true})}catch{gaps.push({start:item.start,end:item.end});continue}
    if(item.start>at)segments.push({type:'text',text:source.slice(at,item.start)})
    segments.push(math);at=item.end
  }
  if(!segments.length&&(!keepUnresolved||!gaps.length))return null
  if(at<source.length)segments.push({type:'text',text:source.slice(at)})
  try{return{...validateInlineMath({segments},source,{sourceAlignedParser:true}),gaps,enabled:true,origin:{engine:'mineru',parserVersion,alignment:'unique-prose-context'},request:null}}catch{return null}
}

export function indexInlineRecords(content) {
  const blocks = Array.isArray(content?.blocks) ? content.blocks : (content?.pages ?? []).flatMap(page => page.blocks ?? [])
  const parser = {}, byId = new Map()
  for (const block of blocks) {
    byId.set(block.id, block)
    const record = readInlineRecord(block.parserInlineMath, block.text)
    if (record) parser[block.id] = record
  }
  return { parser, byId }
}

// Only visit saved overrides on the second pass. A display-time join can change
// the text for an existing ID, so validate against the reader's actual source.
export function inlineRecordUpdates({ parser, byId }, manual, storedOnly) {
  const updates = {}
  for (const [id, saved] of Object.entries(manual ?? {})) {
    const block = byId.get(id)
    const record = block && readInlineRecord(saved, block.text)
    if (record) updates[id] = storedOnly ? combineInlineRecords(parser[id], record) : record
  }
  return updates
}

export function contentInlineRecords(content, manual) {
  const index = indexInlineRecords(content)
  return Object.assign(index.parser, inlineRecordUpdates(index, manual, true))
}
