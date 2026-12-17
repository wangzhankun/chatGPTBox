import assert from 'node:assert/strict'
import { test } from 'node:test'
import { registerWebAccountPageBridge } from '../../../src/content-script/web-account/page-bridge.mjs'

function createPort() {
  const messages = []
  const messageListeners = new Set()
  const disconnectListeners = new Set()
  return {
    name: 'chatgptbox-web-account:qwen:request-1',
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
    async emitMessage(message) {
      for (const listener of [...messageListeners]) await listener(message)
    },
    disconnectFromBackground() {
      for (const listener of [...disconnectListeners]) listener()
    },
  }
}

test('page bridge streams only user-triggered generation and keeps conversation identity', async () => {
  let generation
  let resolveGeneration
  const adapter = {
    isSupportedHost: () => true,
    getLoginState: async () => ({ loggedIn: true }),
    generate: (args) => {
      generation = args
      args.onUpdate({ answer: 'partial' })
      return new Promise((resolve) => {
        resolveGeneration = resolve
      })
    },
  }
  const ports = []
  registerWebAccountPageBridge({
    runtime: { onConnect: { addListener: (listener) => ports.push(listener) } },
    createPageAdapter: () => adapter,
  })
  const port = createPort()
  ports[0](port)
  port.emitMessage({
    type: 'GENERATE_WEB_ACCOUNT_TEXT',
    question: 'question',
    conversation: { sessionId: 's1' },
  })
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(generation.question, 'question')
  assert.deepEqual(generation.conversation, { sessionId: 's1' })
  assert.deepEqual(port.messages, [{ answer: 'partial', done: false }])
  await port.emitMessage({ type: 'CANCEL_WEB_ACCOUNT_GENERATE' })
  assert.equal(generation.signal.aborted, true)
  resolveGeneration({ answer: 'ignored', sessionId: 's1' })
  await Promise.resolve()
  assert.equal(port.messages.length, 1)
})

test('page bridge maps an expired account to a login error', async () => {
  const ports = []
  registerWebAccountPageBridge({
    runtime: { onConnect: { addListener: (listener) => ports.push(listener) } },
    createPageAdapter: () => ({
      isSupportedHost: () => true,
      getLoginState: async () => ({ loggedIn: false }),
    }),
  })
  const port = createPort()
  ports[0](port)
  await port.emitMessage({ type: 'GENERATE_WEB_ACCOUNT_TEXT', question: 'question' })
  assert.deepEqual(port.messages, [{ error: 'UNAUTHORIZED' }])
})

test('page bridge does not throw when a failed request has already disconnected', async () => {
  const ports = []
  registerWebAccountPageBridge({
    runtime: { onConnect: { addListener: (listener) => ports.push(listener) } },
    createPageAdapter: () => ({
      isSupportedHost: () => true,
      getLoginState: async () => ({ loggedIn: true }),
      generate: async () => {
        throw new Error('Provider unavailable')
      },
    }),
  })
  const port = createPort()
  port.postMessage = () => {
    throw new Error('Port disconnected')
  }
  ports[0](port)
  await port.emitMessage({ type: 'GENERATE_WEB_ACCOUNT_TEXT', question: 'question' })
})
