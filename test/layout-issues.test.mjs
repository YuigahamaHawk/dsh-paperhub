import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { transform } from 'esbuild'
import { createT } from '../client-src/i18n.js'
import * as issues from '../client-src/layout-issues.js'
import * as retry from '../client-src/layout-retry.js'
import * as pipeline from '../client-src/layout-pipeline.js'
import { VISION_LAYOUT_VERSION } from '../client-src/vision-layout.js'

// Inspect the rendered controls without a desktop shell, PDF renderer or paid calls.
const deps = {
  react: { createElement(tag, props, ...children) {
    if (typeof tag === 'function') return tag(props)
    return { tag, props, children: children.flat().filter(Boolean) }
  } },
  './layout-pipeline.js': pipeline,
  './layout-retry.js': retry,
  './layout-issues.js': issues,
  './pdf-engine.js': {},
}
const source = await readFile(new URL('../client-src/layout-status.jsx', import.meta.url), 'utf8')
const { code } = await transform(source, { loader: 'jsx', format: 'cjs', target: 'node20' })
const module = { exports: {} }
new Function('require', 'module', 'exports', code)(id => deps[id], module, module.exports)
const { LayoutStatus } = module.exports
const text = element => element.children ? element.children.map(text).join('') : String(element)
const find = (element, tag) => element.tag === tag ? [element] : (element.children ?? []).flatMap(el => find(el, tag))

function render(content, locale='zh-CN', onRefreshFailed = () => {}) {
  const t = createT({})
  t.setLocaleOverride(locale)
  return LayoutStatus({ content: { visionLayoutStatus:'partial', ...content }, t, onRefreshFailed })
}

const caption = page => ({ page, stage:'validation', message:'Cannot verify a unique caption for figure' })
const invalid = page => ({ page, stage:'vision', code:'vision-invalid', message:'The visual model did not return a valid layout object' })
const fallback = n => ({ n, layoutFailed:true, vision:{ version:VISION_LAYOUT_VERSION, mediaFallback:true } })

test('vision format details are localized, grouped by issue and safe for old or unknown response formats', () => {
  const codes = ['empty','non-json','incomplete','syntax','envelope','wrong-page','missing-regions','syntax','__proto__']
  const errors = codes.map((visionIssue,i) => ({ ...invalid(i+1), visionIssue, message:'private data' }))
  const content = { visionLayoutErrors:[...errors, invalid(10)] }
  const [details] = find(render(content), 'details')
  assert.equal(find(details,'li').length, 8)
  assert.match(text(details), /空回复.*结构化.*不完整.*4、8.*格式有误.*唯一的 PDF 页面.*页码不一致.*区域列表.*9–10.*排版数据无效/)
  const english = text(render(content, 'en'))
  assert.match(english, /empty response.*structured layout.*ended before.*formatting error.*single PDF page.*page number.*list of page regions.*invalid layout data/)
  assert.doesNotMatch(english + text(details), /private data|__proto__/)
})

test('caption checks do not inflate the failure count or appear in the charged retry for failed pages', () => {
  const pages = Array.from({length:115}, (_,i)=>i<85?fallback(i+1):{n:i+1,layoutFailed:true})
  const content = { pages, visionLayoutErrors:pages.map(p => p.n<=91?caption(p.n):invalid(p.n)) }
  let requests=0
  const ui=render(content, 'zh-CN', () => requests++)
  assert.match(text(ui.children[0]), /24 页排版失败.*91 页图表配注待核对.*跳过/)
  const [failure, review]=find(ui, 'details')
  assert.match(text(failure), /失败详情（24）.*92–115.*视觉模型返回/)
  assert.equal(find(failure, 'li').length, 1)
  assert.equal(find(failure, 'button').length, 0)
  assert.match(text(review), /已保留可用内容.*85 页.*1–85.*整页显示原版.*6 页.*86–91/)
  const [confirm]=find(review, 'button')
  assert.match(text(confirm), /91.*计费/)
  assert.equal(requests,0)
  confirm.props.onClick()
  assert.equal(requests,1)
})

test('a caption-only document shows a neutral notice, preserved layout and a distinct local reparse action', () => {
  const content={
    visionLayoutModel:'MinerU · local',
    pages:[{n:1,vision:{version:VISION_LAYOUT_VERSION,mediaContract:true}},fallback(2)],
    visionLayoutErrors:[{page:1,stage:'validation',code:'media-caption'},caption(2)],
  }
  const ui=render(content)
  assert.doesNotMatch(ui.props.className,/is-partial/)
  assert.doesNotMatch(text(ui),/失败|计费/)
  assert.match(text(ui),/MinerU.*2 页.*沿用上次通过校验的排版/)
  assert.match(text(render(content,'en')),/2 pages need caption review.*Retry layout skips.*MinerU/)
})

test('grouping repeated failures keeps deferred pages and boundary reviews separate', () => {
  const t = createT({})
  const errors=[invalid(9),invalid(2),invalid(3), invalid(9),
    {page:null,deferredPages:[10,11],code:'model-auth-paused'},
    {page:null,stage:'paragraphs',fromPage:4,toPage:5}]
  const groups=issues.groupLayoutFailures(errors,t)
  assert.equal(groups.length,3)
  assert.equal(issues.pageRanges(groups[0].pages,t),'2–3, 9')
  assert.deepEqual(groups[1].error.deferredPages,[10,11])
  assert.equal(groups[2].error.fromPage,4)
})

test('an older refresh failure cannot put a preserved caption fallback back into ordinary retry', () => {
  const content = {pages:[fallback(1),{n:2,layoutFailed:true}],visionLayoutErrors:[invalid(1),invalid(2)]}
  assert.deepEqual(pipeline.layoutRetryPlan(content).pending,[2])
  const [failure,review] = find(render(content),'details')
  assert.match(text(failure),/失败详情（1）.*第 2 页/)
  assert.match(text(review),/上次重新识别未成功.*第 1 页/)
})
