import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createWebAccountProxy } from '../../../src/background/web-account-proxy.mjs'

function createPort() {
  const messages = []
  const messageListeners = new Set()
  const disconnectListeners = new Set()
  return {
    messages,
    onMessage: {
      addListener: (listener) => messageListeners.add(listener),
      removeListener: (listener) => messageListeners.delete(listener),
    },
    onDisconnect: {
      addListener: (listener) => disconnectListeners.add(listener),
      removeListener: (listener) => disconnectListeners.delete(listener),
    },
    postMessage: (message) => messages.push(message),
    disconnect() {},
    emitMessage(message) {
      for (const listener of [...messageListeners]) listener(message)
    },
  }
}

function createHarness() {
  const port = createPort()
  const created = []
  const tabs = {
    async get(tabId) {
      return { id: tabId, url: 'https://chat.deepseek.com/' }
    },
    async query() {
      return [{ id: 7, url: 'https://chat.deepseek.com/' }]
    },
    connect() {
      return port
    },
    async create(options) {
      created.push(options)
      return { id: 8, ...options }
    },
  }
  return { created, port, proxy: createWebAccountProxy({ tabs }) }
}

test('web account proxy forwards every streamed answer', async () => {
  const { port, proxy } = createHarness()
  const updates = []
  const pending = proxy.generate({
    provider: 'deepseek',
    question: 'private question',
    session: { webAccountConversations: {} },
    model: 'chat',
    onUpdate: (answer) => updates.push(answer),
  })
  await Promise.resolve()
  await Promise.resolve()
  port.emitMessage({ answer: 'Hello', done: false })
  port.emitMessage({ answer: 'Hello world', done: true, conversation: { sessionId: 's1' } })
  assert.deepEqual(await pending, { answer: 'Hello world', conversation: { sessionId: 's1' } })
  assert.deepEqual(updates, ['Hello'])
})

test('web account proxy cancels the matching page generation', async () => {
  const { port, proxy } = createHarness()
  const controller = new AbortController()
  const pending = proxy.generate({
    provider: 'deepseek',
    question: 'private question',
    session: { webAccountConversations: {} },
    model: 'chat',
    signal: controller.signal,
  })
  await Promise.resolve()
  await Promise.resolve()
  controller.abort()
  await assert.rejects(pending, { code: 'MODEL_GATEWAY_ABORTED' })
  assert.deepEqual(port.messages.at(-1), { type: 'CANCEL_WEB_ACCOUNT_GENERATE' })
})

test('web account proxy opens the official login page when no tab is available', async () => {
  const { created, proxy } = createHarness()
  proxy.generate = proxy.generate.bind(proxy)
  const tabs = {
    async query() {
      return []
    },
    async create(options) {
      created.push(options)
      return { id: 9, ...options }
    },
  }
  await assert.rejects(
    createWebAccountProxy({ tabs }).generate({ provider: 'qwen', session: {} }),
    { code: 'MODEL_LOGIN_REQUIRED' },
  )
  assert.equal(created[0].url, 'https://www.qianwen.com/?chatgptbox_notification=true')
})

test('web account proxy rejects an empty provider response instead of completing it', async () => {
  const { port, proxy } = createHarness()
  const pending = proxy.generate({ provider: 'deepseek', question: 'question', session: {} })
  await Promise.resolve()
  await Promise.resolve()
  port.emitMessage({ answer: '', done: true })
  await assert.rejects(pending, { code: 'MODEL_GATEWAY_PROVIDER_ERROR' })
})

test('web account proxy reports a page connection failure', async () => {
  const tabs = {
    async query() {
      return [{ id: 7, url: 'https://www.qianwen.com/' }]
    },
    connect() {
      throw new Error('Receiving end does not exist')
    },
  }
  await assert.rejects(
    createWebAccountProxy({ tabs }).generate({
      provider: 'qwen',
      question: 'question',
      session: {},
    }),
    { code: 'MODEL_PROVIDER_PAGE_REQUIRED' },
  )
})

test('web account proxy reloads and reconnects when a stale provider tab has no bridge', async () => {
  const port = createPort()
  let connections = 0
  let reloadedTabId = null
  const tabs = {
    async query() {
      return [{ id: 7, url: 'https://www.qianwen.com/' }]
    },
    connect() {
      connections += 1
      if (connections === 1) throw new Error('Receiving end does not exist')
      return port
    },
    async reload(tabId) {
      reloadedTabId = tabId
    },
  }
  const pending = createWebAccountProxy({ tabs }).generate({
    provider: 'qwen',
    question: 'question',
    session: {},
  })
  const waitForRequest = setInterval(() => {
    if (port.messages.some((message) => message.type === 'GENERATE_WEB_ACCOUNT_TEXT')) {
      clearInterval(waitForRequest)
      port.emitMessage({ answer: 'answer', done: true })
    }
  }, 0)
  assert.equal((await pending).answer, 'answer')
  assert.equal(reloadedTabId, 7)
  assert.equal(connections, 2)
})
