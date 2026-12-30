import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createChatScroll } from '../client-src/chat-scroll.js'

function log() {
  let y = 0
  return {
    clientHeight: 500,
    scrollHeight: 900,
    get scrollTop() { return y },
    set scrollTop(value) { y = Math.max(0, Math.min(this.scrollHeight - this.clientHeight, value)) },
  }
}

test('chat follows new output until the reader scrolls back and stays put through completion', () => {
  const chat = createChatScroll(), body = log()
  chat.sync(body)
  assert.equal(body.scrollTop, 400)
  body.scrollHeight += 150
  chat.sync(body)
  assert.equal(body.scrollTop, 550)
  body.scrollTop = 215
  chat.observe(body)
  for (const height of [1100, 1350, 2000, 1995, 2010]) {
    body.scrollHeight = height
    chat.sync(body)
    assert.equal(body.scrollTop, 215)
  }
})

test('scrolling partway down does not reattach until the bottom, including fractional pixels', () => {
  const chat = createChatScroll(), body = log()
  chat.sync(body)
  body.scrollTop = 10
  chat.observe(body)
  body.scrollTop = 345
  chat.observe(body)
  body.scrollHeight = 1200
  chat.sync(body)
  assert.equal(body.scrollTop, 345)
  body.scrollTop = 699.5
  chat.observe(body)
  body.scrollHeight = 1230
  chat.sync(body)
  assert.equal(body.scrollTop, 730)
})

test('a pending scroll event wins over a new chunk, and a new question resets following', () => {
  const chat = createChatScroll(), body = log()
  chat.sync(body)
  body.scrollTop = 335
  body.scrollHeight += 150
  chat.sync(body)
  assert.equal(body.scrollTop, 335)
  chat.observe(body)
  chat.reset()
  chat.sync(body)
  assert.equal(body.scrollTop, 550)
})
