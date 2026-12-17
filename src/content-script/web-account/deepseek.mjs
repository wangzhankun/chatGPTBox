import { getWebAccountProviderByHostname } from './providers.mjs'

const DEEPSEEK_API_ROOT = '/api/v0'

function readToken(storage) {
  const token = storage.getItem('userToken')
  if (token && token !== 'null' && token !== 'undefined') return token
  return null
}

async function parseResponse(response) {
  if (response.status === 401 || response.status === 403) throw new Error('UNAUTHORIZED')
  if (!response.ok) throw new Error(`DeepSeek request failed (${response.status})`)
  const body = await response.json()
  const code = body?.data?.biz_code
  if (code === 40100 || code === 40101 || code === 40102) throw new Error('UNAUTHORIZED')
  if (code !== undefined && code !== 0) throw new Error(`DeepSeek request failed (${code})`)
  return body?.data?.biz_data
}

function readDeltaText(delta) {
  if (!delta || typeof delta !== 'object') return ''
  if (typeof delta.content === 'string') return delta.content
  return ''
}

export function consumeDeepSeekEvent(data, state) {
  if (data === '[DONE]') return { ...state, done: true }
  let event
  try {
    event = JSON.parse(data)
  } catch {
    return state
  }
  const response = event.response ?? event
  const content = (response.delta_list ?? response.deltaList ?? []).map(readDeltaText).join('')
  const sessionId = response.chat_session_id ?? response.chatSessionId ?? state.sessionId
  const messageId = response.message_id ?? response.messageId ?? state.messageId
  return {
    answer: state.answer + content,
    sessionId,
    messageId,
    done:
      response.finish_reason !== undefined ||
      response.finishReason !== undefined ||
      event.type === 'finish',
  }
}

async function readStream(response, state, onUpdate, signal) {
  if (!response.ok) await parseResponse(response)
  if (!response.body) throw new Error('DeepSeek returned an empty response')
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let currentState = state
  const consumeBuffer = (final) => {
    const lines = buffer.split('\n')
    buffer = final ? '' : lines.pop()
    for (const line of lines) {
      if (!line.startsWith('data:')) continue
      currentState = consumeDeepSeekEvent(line.slice(5).trim(), currentState)
      onUpdate({ ...currentState })
    }
  }
  try {
    while (!signal.aborted) {
      const { done, value } = await reader.read()
      buffer += decoder.decode(value || new Uint8Array(), { stream: !done })
      consumeBuffer(done)
      if (done) break
    }
  } finally {
    reader.releaseLock()
  }
  return currentState
}

export function createDeepSeekPageAdapter({ storage, fetchImpl } = {}) {
  storage ||= window.localStorage
  const fetchPage = fetchImpl || globalThis.fetch.bind(globalThis)
  async function request(path, { body, token, signal } = {}) {
    const response = await fetchPage(`${DEEPSEEK_API_ROOT}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    })
    return { response, token }
  }
  return {
    provider: 'deepseek',
    isSupportedHost: () => getWebAccountProviderByHostname(location.hostname) === 'deepseek',
    async getLoginState() {
      return { loggedIn: Boolean(readToken(storage)) }
    },
    async generate({ question, model, conversation, onUpdate, signal }) {
      const token = readToken(storage)
      if (!token) throw new Error('UNAUTHORIZED')
      let sessionId = conversation?.sessionId
      let messageId = conversation?.messageId
      if (!sessionId) {
        const { response } = await request('/chat_session/create', {
          body: { character_id: null },
          token,
          signal,
        })
        const data = await parseResponse(response)
        sessionId = data?.id
        messageId = data?.current_message_id
        if (!sessionId) throw new Error('DeepSeek could not create a conversation')
      }
      const { response } = await request('/chat/completion', {
        body: {
          chat_session_id: sessionId,
          parent_message_id: messageId ?? null,
          prompt: question,
          ref_file_ids: [],
          thinking_enabled: model === 'reasoner',
          search_enabled: false,
        },
        token,
        signal,
      })
      return readStream(
        response,
        { answer: '', sessionId, messageId, done: false },
        onUpdate,
        signal,
      )
    },
  }
}
