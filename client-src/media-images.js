import {acquireReadingPdf} from './reader-pdf.js'
import {renderRegionImage,regionImageKey} from './pdf-view.jsx'

/** One lazy PDF handle and one render queue per mounted catalog. No model calls. */
export function createMediaImages({api,doc}){
  let opened=null,queue=Promise.resolve(),closed=false,openFailed=false
  const tasks=new Map()
  const image=(entry,{retry=false}={})=>{
    if(doc.format!=='pdf')return Promise.resolve(entry.block.image??entry.block.src??'')
    const key=regionImageKey(doc.id,entry.block,entry.block.kind)
    if(!retry && tasks.has(key))return tasks.get(key)
    const task=queue.then(async()=>{
      if(closed)throw new Error('Catalog closed')
      if (retry && openFailed) {
        opened = null
        openFailed = false
      }
      opened??=acquireReadingPdf(api,doc.id)
      let handle
      try {
        handle = await opened
      } catch (error) {
        openFailed = true
        throw error
      }
      if(closed)throw new Error('Catalog closed')
      return renderRegionImage(handle.pdf,entry.block,entry.block.kind==='pageFigure'?'page':entry.block.kind,doc.id)
    })
    queue=task.catch(()=>{})
    tasks.set(key,task)
    task.catch(()=>{if(tasks.get(key)===task)tasks.delete(key)})
    return task
  }
  return {image,dispose(){closed=true;queue.finally(async()=>{if(opened)try{(await opened).release()}catch{}})}}
}
