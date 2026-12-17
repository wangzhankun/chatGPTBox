import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  consumeDeepSeekEvent,
  createDeepSeekPageAdapter,
  solveDeepSeekPow,
} from '../../../src/content-script/web-account/deepseek.mjs'

const encoder = new TextEncoder()

function streamResponse(events) {
  return new Response(
    new ReadableStream({
      start(controller) {
        for (const event of events) {
          const chunk =
            typeof event === 'string'
              ? `data: ${event}\n\n`
              : `event: ${event.event}\ndata: ${JSON.stringify(event.data)}\n\n`
          controller.enqueue(encoder.encode(chunk))
        }
        controller.close()
      },
    }),
  )
}

function fragmentedStreamResponse(chunks) {
  return new Response(
    new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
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

test('DeepSeek event consumption supports the current patch stream', () => {
  const initial = { answer: '', sessionId: 'session', messageId: null, done: false }
  const ready = consumeDeepSeekEvent(
    JSON.stringify({ response_message_id: 42, request_message_id: 41 }),
    initial,
    'ready',
  )
  assert.equal(ready.messageId, 42)
  const protocol = { operation: 'SET', path: '' }
  const first = consumeDeepSeekEvent(
    JSON.stringify({ p: 'response/fragments/0/content', o: 'SET', v: 'Hello' }),
    ready,
    'delta',
    protocol,
  )
  const second = consumeDeepSeekEvent(
    JSON.stringify({ o: 'APPEND', v: ' world' }),
    first,
    'delta',
    protocol,
  )
  const done = consumeDeepSeekEvent('{}', second, 'finish', protocol)
  assert.deepEqual(done, {
    answer: 'Hello world',
    sessionId: 'session',
    messageId: 42,
    done: true,
  })
})

test('DeepSeek event consumption expands batch patches with independent state', () => {
  const protocol = { operation: 'SET', path: '' }
  const result = consumeDeepSeekEvent(
    JSON.stringify({
      p: 'response',
      o: 'BATCH',
      v: [
        { p: 'fragments/0/content', o: 'SET', v: 'Hello' },
        { o: 'APPEND', v: ' world' },
        { p: 'fragments/1/content', o: 'SET', v: '!' },
      ],
    }),
    { answer: '', sessionId: 'session', messageId: 42, done: false },
    'delta',
    protocol,
  )
  assert.equal(result.answer, 'Hello world!')
})

test('DeepSeek proof of work matches official hash vectors', () => {
  const answer = solveDeepSeekPow({
    algorithm: 'DeepSeekHashV1',
    challenge: 'd4a2ea58c89e40887c933484868380c6f803eaa8dc53a3b9df8e431b921a4f09',
    salt: 'testsalt',
    expire_at: 1700000000,
    difficulty: 1000,
  })
  assert.equal(answer, 42)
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
          code: 0,
          data: {
            biz_code: 0,
            biz_data: { chat_session: { id: 'session-1' }, ttl_seconds: 300 },
          },
        })
      }
      if (url.endsWith('/chat/create_pow_challenge')) {
        return Response.json({
          code: 0,
          data: {
            biz_code: 0,
            biz_data: {
              challenge: {
                algorithm: 'DeepSeekHashV1',
                challenge: 'd4a2ea58c89e40887c933484868380c6f803eaa8dc53a3b9df8e431b921a4f09',
                salt: 'testsalt',
                difficulty: 1000,
                expire_at: 1700000000,
                signature: 'signature',
                target_path: '/api/v0/chat/completion',
              },
            },
          },
        })
      }
      return streamResponse([
        {
          event: 'delta',
          data: { p: 'response/fragments/0/content', o: 'SET', v: 'answer' },
        },
        { event: 'finish', data: {} },
      ])
    },
  })
  const signal = new AbortController().signal
  const result = await adapter.generate({
    question: '你是谁',
    model: 'reasoner',
    signal,
    onUpdate: (update) => updates.push(update.answer),
  })
  assert.equal(requests[0].url, '/api/v0/chat_session/create')
  assert.deepEqual(requests[0].body, {})
  assert.equal(requests[1].url, '/api/v0/chat/create_pow_challenge')
  assert.equal(requests[2].url, '/api/v0/chat/completion')
  assert.deepEqual(requests[2].body, {
    chat_session_id: 'session-1',
    parent_message_id: null,
    prompt: '你是谁',
    ref_file_ids: [],
    thinking_enabled: true,
    search_enabled: false,
  })
  assert.equal(requests[2].signal, signal)
  assert.equal(result.answer, 'answer')
  assert.equal(result.sessionId, 'session-1')
  assert.deepEqual(updates, ['answer', 'answer'])
})

test('DeepSeek page adapter assembles chunked named SSE events', async () => {
  const adapter = createDeepSeekPageAdapter({
    storage: createStorage(),
    fetchImpl: async (url) => {
      if (url.endsWith('/chat/create_pow_challenge')) {
        return Response.json({
          data: {
            biz_code: 0,
            biz_data: {
              challenge: {
                algorithm: 'DeepSeekHashV1',
                challenge: 'd4a2ea58c89e40887c933484868380c6f803eaa8dc53a3b9df8e431b921a4f09',
                salt: 'testsalt',
                difficulty: 1000,
                expire_at: 1700000000,
                signature: 'signature',
                target_path: '/api/v0/chat/completion',
              },
            },
          },
        })
      }
      return fragmentedStreamResponse([
        'event: ready\r\ndata: {"response_message_id":42}\r\n\r\nevent: del',
        'ta\r\ndata: {"p":"response/fragments/0/content","o":"SET",',
        '"v":"我是"}\r\n\r\nevent: delta\r\ndata: {"o":"APPEND","v":"DeepSeek"}\r\n\r\n',
        'event: finish\r\ndata: {}\r\n\r\n',
      ])
    },
  })
  const result = await adapter.generate({
    question: '你是谁',
    model: 'chat',
    conversation: { sessionId: 'session-1' },
    signal: new AbortController().signal,
    onUpdate() {},
  })
  assert.equal(result.answer, '我是DeepSeek')
  assert.equal(result.messageId, 42)
  assert.equal(result.done, true)
})

test('DeepSeek page adapter requires an existing user token', async () => {
  const adapter = createDeepSeekPageAdapter({ storage: createStorage(null) })
  await assert.rejects(adapter.generate({ question: 'question', model: 'chat' }), {
    message: 'UNAUTHORIZED',
  })
})

test('DeepSeek page adapter decodes a JSON-encoded user token', async () => {
  let authorization
  const adapter = createDeepSeekPageAdapter({
    storage: createStorage(JSON.stringify('token')),
    fetchImpl: async (_url, options) => {
      authorization = options.headers.Authorization
      return Response.json({ code: 40003, data: null })
    },
  })
  await assert.rejects(adapter.generate({ question: '你是谁', model: 'chat' }), {
    message: 'UNAUTHORIZED',
  })
  assert.equal(authorization, 'Bearer token')
})
