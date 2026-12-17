import { Keccak } from '@noble/hashes/sha3.js'
import { bytesToHex, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js'
import { getWebAccountProviderByHostname } from './providers.mjs'

const DEEPSEEK_API_ROOT = '/api/v0'
const DEEPSEEK_COMPLETION_PATH = '/api/v0/chat/completion'
const DEFAULT_POW_DIFFICULTY = 144000
const RESPONSE_CONTENT_PATH = /^response\/fragments\/(?:-1|0|[1-9]\d*)\/content$/

function readToken(storage) {
  const token = storage.getItem('userToken')
  if (token && token !== 'null' && token !== 'undefined') {
    if (token.startsWith('"')) {
      try {
        return JSON.parse(token)
      } catch {
        return token
      }
    }
    return token
  }
  return null
}

async function parseResponse(response) {
  if (response.status === 401 || response.status === 403) throw new Error('UNAUTHORIZED')
  if (!response.ok) throw new Error(`DeepSeek request failed (${response.status})`)
  const body = await response.json()
  const rootCode = body?.code
  if ([40002, 40003, 40100, 40101, 40102].includes(rootCode)) throw new Error('UNAUTHORIZED')
  if (rootCode !== undefined && rootCode !== 0) {
    throw new Error(`DeepSeek request failed (${rootCode})`)
  }
  const code = body?.data?.biz_code
  if ([40002, 40003, 40100, 40101, 40102].includes(code)) throw new Error('UNAUTHORIZED')
  if (code !== undefined && code !== 0) throw new Error(`DeepSeek request failed (${code})`)
  return body?.data?.biz_data
}

function readDeltaText(delta) {
  if (!delta || typeof delta !== 'object') return ''
  if (typeof delta.content === 'string') return delta.content
  return ''
}

export function solveDeepSeekPow(challenge) {
  if (challenge.algorithm !== 'DeepSeekHashV1') {
    throw new Error(`Unsupported DeepSeek proof-of-work algorithm (${challenge.algorithm})`)
  }
  const target = bytesToHex(hexToBytes(challenge.challenge))
  const prefix = `${challenge.salt}_${challenge.expire_at}_`
  const difficulty = challenge.difficulty || DEFAULT_POW_DIFFICULTY
  const baseHash = new Keccak(136, 0x06, 32, false, 23).update(utf8ToBytes(prefix))
  for (let answer = 0; answer < difficulty; answer++) {
    const hash = baseHash.clone().update(utf8ToBytes(String(answer)))
    const matches = bytesToHex(hash.digest()) === target
    if (matches) return answer
  }
  throw new Error('DeepSeek proof of work could not be solved')
}

function buildPowHeader(challenge) {
  const response = JSON.stringify({
    algorithm: challenge.algorithm,
    challenge: challenge.challenge,
    salt: challenge.salt,
    answer: solveDeepSeekPow(challenge),
    signature: challenge.signature,
    target_path: challenge.target_path || DEEPSEEK_COMPLETION_PATH,
  })
  const bytes = utf8ToBytes(response)
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

function consumeResponsePatches(patches, state, protocol) {
  protocol.fragments ||= new Map()
  if (!protocol.fragments.size && state.answer) {
    protocol.fragments.set('response/fragments/0/content', state.answer)
  }
  for (const { path, operation, value } of patches) {
    if (!RESPONSE_CONTENT_PATH.test(path) || typeof value !== 'string') continue
    if (operation === 'SET') protocol.fragments.set(path, value)
    if (operation === 'APPEND') {
      protocol.fragments.set(path, (protocol.fragments.get(path) || '') + value)
    }
  }
  return [...protocol.fragments.values()].join('')
}

function parseResponsePatches(data, protocol) {
  const operation = data.o ?? protocol.operation
  const path = data.p ?? protocol.path
  protocol.operation = operation
  protocol.path = path
  if (operation !== 'BATCH') return [{ path, operation, value: data.v }]
  if (!Array.isArray(data.v)) return []
  const nestedProtocol = { operation: 'SET', path: '' }
  return data.v.flatMap((patch) =>
    parseResponsePatches(patch, nestedProtocol).map((parsed) => ({
      ...parsed,
      path: `${path ? `${path}/` : ''}${parsed.path}`,
    })),
  )
}

export function consumeDeepSeekEvent(data, state, eventType, protocol) {
  if (data === '[DONE]') return { ...state, done: true }
  let event
  try {
    event = JSON.parse(data)
  } catch {
    return state
  }
  if (eventType === 'ready') {
    return { ...state, messageId: event.response_message_id ?? state.messageId }
  }
  if (eventType === 'finish') return { ...state, done: true }
  if (eventType === 'delta') {
    return {
      ...state,
      answer: consumeResponsePatches(parseResponsePatches(event, protocol), state, protocol),
    }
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
  let eventType = 'message'
  const protocol = { operation: 'SET', path: '' }
  let currentState = state
  const consumeBuffer = (final) => {
    const lines = buffer.split(/\r?\n/)
    buffer = final ? '' : lines.pop()
    for (const line of lines) {
      if (!line) {
        eventType = 'message'
        continue
      }
      if (line.startsWith('event:')) {
        eventType = line.slice(6).trim()
        continue
      }
      if (!line.startsWith('data:')) continue
      currentState = consumeDeepSeekEvent(line.slice(5).trim(), currentState, eventType, protocol)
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
  async function request(path, { body, token, signal, headers } = {}) {
    const response = await fetchPage(`${DEEPSEEK_API_ROOT}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        'x-client-bundle-id': 'com.deepseek.chat',
        'x-client-platform': 'web',
        'x-client-version': '2.10.2',
        'x-client-locale': navigator.language,
        'x-client-timezone-offset': String(-new Date().getTimezoneOffset() * 60),
        ...headers,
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
          body: {},
          token,
          signal,
        })
        const data = await parseResponse(response)
        sessionId = data?.chat_session?.id ?? data?.id
        messageId = data?.current_message_id
        if (!sessionId) throw new Error('DeepSeek could not create a conversation')
      }
      const { response: challengeResponse } = await request('/chat/create_pow_challenge', {
        body: { target_path: DEEPSEEK_COMPLETION_PATH },
        token,
        signal,
      })
      const challenge = (await parseResponse(challengeResponse))?.challenge
      if (!challenge) throw new Error('DeepSeek could not create a proof-of-work challenge')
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
        headers: { 'X-DS-PoW-Response': buildPowHeader(challenge) },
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
