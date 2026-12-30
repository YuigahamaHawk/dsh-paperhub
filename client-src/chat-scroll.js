// One controller per mounted chat. Stream updates must not move a reader
// looking back through the conversation, including when the reply is saved.
export function createChatScroll() {
  let following = true
  let lastTop = 0

  function observe(body) {
    const top = body.scrollTop
    // scrollTop can be fractional, whereas the two heights are rounded.
    if (body.scrollHeight - body.clientHeight - top <= 2) following = true
    else if (top < lastTop) following = false
    lastTop = top
  }

  return {
    observe,
    get following() { return following },
    reset() {
      following = true
      lastTop = 0
    },
    sync(body) {
      // A chunk can render between the user's scroll and its scroll event.
      if (body.scrollTop < lastTop) observe(body)
      if (!following) return
      body.scrollTop = body.scrollHeight
      lastTop = body.scrollTop
    },
  }
}
