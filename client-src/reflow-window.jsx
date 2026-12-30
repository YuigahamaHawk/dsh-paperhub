import React from 'react'
import { resolveReadingAnchor } from './source-anchors.js'
import { readingBatches, revealReadingTarget } from './reflow-batches.js'
import { snapshotReadingPosition, restoreReadingPosition } from './reflow-position.js'

// A distant bookmark must be mounted in the same commit that aligns the reader.
// Other batches expand on approach and stay mounted for selections and notes
// until the view is closed. No observers or rendered trees survive tab changes.
export class ReflowWindow extends React.Component {
  constructor(props) {
    super(props)
    const { reader, blocks } = props
    const anchor = resolveReadingAnchor(blocks, reader.session?.ui, reader.doc?.progress)
    this.state = {
      blocks, batches: readingBatches(blocks),
      shown: revealReadingTarget(new Set(), anchor?.index ?? 0, blocks.length),
    }
  }
  static getDerivedStateFromProps({ blocks, reader }, state) {
    const request = reader.reflowRequest
    if (blocks === state.blocks && request === state.request) return null
    const id = request?.blockId
    let index = id ? blocks.findIndex(block => block.id === id || block.sourceIds?.includes(id)) : -1
    if (index < 0 && blocks !== state.blocks) {
      index = resolveReadingAnchor(blocks, reader.session?.ui, reader.doc?.progress)?.index ?? 0
    }
    return {
      request, blocks, batches: blocks === state.blocks ? state.batches : readingBatches(blocks),
      shown: revealReadingTarget(state.shown, index, blocks.length),
    }
  }
  observe() {
    this.observer?.disconnect()
    this.observer = null
    const root = this.props.reader.scrollRoot
    if (!root || typeof IntersectionObserver !== 'function') return
    const gaps = root.querySelectorAll('[data-dr-gap]')
    if (!gaps.length) return
    this.observer = new IntersectionObserver((entries, observer) => {
      if (observer !== this.observer) return
      const near = entries.filter(entry => entry.isIntersecting && root.contains(entry.target))
      if (near.length) this.setState(({ shown }) => ({
        shown: new Set([...shown, ...near.map(entry => Number(entry.target.dataset.drGap))]),
      }))
    }, { root, rootMargin: '1800px 0px' })
    for (const gap of gaps) this.observer.observe(gap)
  }
  componentDidMount() { this.observe() }
  getSnapshotBeforeUpdate(previous, old) {
    if (old.shown === this.state.shown || old.request !== this.state.request) return null
    const root = previous.reader.scrollRoot
    const point = snapshotReadingPosition(root)
    // A scrollbar drag can land completely inside an unmeasured gap.
    return point && point.offset < root.clientHeight ? point : null
  }
  componentDidUpdate(previous, old, point) {
    const root = this.props.reader.scrollRoot
    restoreReadingPosition(root, point)
    // After a scrollbar jump, the first scroll event may have fired over a
    // placeholder. Re-evaluate the active chapter now that real blocks exist.
    if (old.shown !== this.state.shown && old.request === this.state.request) this.props.reader.onBatchesMounted()
    if (previous.reader.scrollRoot !== root || old.shown !== this.state.shown || old.batches !== this.state.batches) this.observe()
  }
  componentWillUnmount() {
    this.observer?.disconnect()
    this.observer = null
  }
  render() {
    const { batches, blocks, shown } = this.state
    const children = []
    batches.forEach(({ start, end, height }, index) => {
      if (batches.length > 2 && !shown.has(index) && typeof IntersectionObserver === 'function') {
        children.push(React.createElement('div', {
          key: 'gap-' + index, 'data-dr-gap': index, 'aria-hidden': true, style: { height: height + 'em' },
        }))
      } else {
        for (let i = start; i < end; i++) children.push(this.props.renderBlock(blocks[i], i))
      }
    })
    return children
  }
}
