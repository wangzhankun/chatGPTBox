import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  consumeDeepSeekEvent,
  createDeepSeekPageAdapter,
} from '../../../src/content-script/web-account/deepseek.mjs'

const encoder = new TextEncoder()

function streamResponse(events) {
  return new Response(
    new ReadableStream({
      start(controller) {
        for (const event of events) controller.enqueue(encoder.encode(`data: ${event}\n\n`))
        controller.close()
      },
    }),
  )
}

function createStorage(token = 'token') {
  return { getItem: (key) => (key === 'userToken' ? token : null) }
}

test('DeepSeek event consumption accumulates incremental content', () => {
  const initial = { answer: '', sessionId: 'session', messageId: null, done: false }
  const first = consumeDeepSeekEvent(
    JSON.stringify({ response: { delta_list: [{ content: 'Hello' }], message_id: 'm1' } }),
    initial,
  )
  const second = consumeDeepSeekEvent(
    JSON.stringify({ response: { delta_list: [{ content: ' world' }], finish_reason: 'stop' } }),
    first,
  )
  assert.deepEqual(second, {
    answer: 'Hello world',
    sessionId: 'session',
    messageId: 'm1',
    done: true,
  })
})

test('DeepSeek page adapter creates a session and streams the answer', async () => {
  const requests = []
  const updates = []
  const adapter = createDeepSeekPageAdapter({
    storage: createStorage(),
    fetchImpl: async (url, options) => {
      requests.push({ url, body: JSON.parse(options.body), signal: options.signal })
      if (url.endsWith('/chat_session/create')) {
        return Response.json({
          data: { biz_code: 0, biz_data: { id: 'session-1', current_message_id: 'parent-1' } },
        })
      }
      return streamResponse([
        JSON.stringify({ response: { delta_list: [{ content: 'answer' }] } }),
        '[DONE]',
      ])
    },
  })
  const signal = new AbortController().signal
  const result = await adapter.generate({
    question: 'question',
    model: 'reasoner',
    signal,
    onUpdate: (update) => updates.push(update.answer),
  })
  assert.equal(requests[0].url, '/api/v0/chat_session/create')
  assert.deepEqual(requests[1].body, {
    chat_session_id: 'session-1',
    parent_message_id: 'parent-1',
    prompt: 'question',
    ref_file_ids: [],
    thinking_enabled: true,
    search_enabled: false,
  })
  assert.equal(requests[1].signal, signal)
  assert.equal(result.answer, 'answer')
  assert.equal(result.sessionId, 'session-1')
  assert.deepEqual(updates, ['answer', 'answer'])
})

test('DeepSeek page adapter requires an existing user token', async () => {
  const adapter = createDeepSeekPageAdapter({ storage: createStorage(null) })
  await assert.rejects(adapter.generate({ question: 'question', model: 'chat' }), {
    message: 'UNAUTHORIZED',
  })
})
