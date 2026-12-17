import {
  getWebAccountLoginUrl,
  webAccountProviders,
} from '../content-script/web-account/providers.mjs'

export const WEB_ACCOUNT_PROXY_PORT_PREFIX = 'chatgptbox-web-account:'
const REQUEST_TIMEOUT_MS = 10 * 60 * 1000

function createError(code, modelName) {
  const error = new Error(code)
  error.code = code
  error.modelName = modelName
  return error
}

function isProviderUrl(url, provider) {
  try {
    const parsed = new URL(url)
    return webAccountProviders[provider]?.hosts.has(parsed.hostname)
  } catch {
    return false
  }
}

export function createWebAccountProxy({ tabs }) {
  const tabIds = new Map()

  async function resolveTab(provider) {
    if (!webAccountProviders[provider]) throw createError('MODEL_GATEWAY_UNSUPPORTED', provider)
    const savedTabId = tabIds.get(provider)
    if (savedTabId) {
      try {
        const tab = await tabs.get(savedTabId)
        if (isProviderUrl(tab?.url, provider)) return savedTabId
      } catch {
        // Re-resolve if the previous tab has closed.
      }
    }
    const candidates = await tabs.query({ url: [`${webAccountProviders[provider].origin}/*`] })
    const tabId = candidates.find((tab) => isProviderUrl(tab.url, provider))?.id
    if (tabId) {
      tabIds.set(provider, tabId)
      return tabId
    }
    const created = await tabs.create({ url: getWebAccountLoginUrl(provider), active: true })
    tabIds.set(provider, created.id)
    throw createError('MODEL_LOGIN_REQUIRED', provider)
  }

  return {
    async generate({ provider, question, session, model, signal, onUpdate }) {
      let tabId = await resolveTab(provider)
      if (signal?.aborted) throw createError('MODEL_GATEWAY_ABORTED', provider)
      let port
      try {
        port = tabs.connect(tabId, {
          name: `${WEB_ACCOUNT_PROXY_PORT_PREFIX}${provider}:${crypto.randomUUID()}`,
        })
      } catch {
        try {
          await tabs.reload(tabId)
          tabId = await resolveTab(provider)
          port = tabs.connect(tabId, {
            name: `${WEB_ACCOUNT_PROXY_PORT_PREFIX}${provider}:${crypto.randomUUID()}`,
          })
        } catch {
          throw createError('MODEL_PROVIDER_PAGE_REQUIRED', provider)
        }
      }
      return new Promise((resolve, reject) => {
        let answer = ''
        let settled = false
        const timeoutId = setTimeout(
          () => settle(reject, createError('MODEL_GATEWAY_PROVIDER_ERROR', provider)),
          REQUEST_TIMEOUT_MS,
        )
        const cleanup = () => {
          clearTimeout(timeoutId)
          signal?.removeEventListener('abort', handleAbort)
          port.onMessage.removeListener(handleMessage)
          port.onDisconnect.removeListener(handleDisconnect)
          try {
            port.disconnect()
          } catch {
            // The provider page already disconnected.
          }
        }
        const settle = (callback, value) => {
          if (settled) return
          settled = true
          cleanup()
          callback(value)
        }
        const handleMessage = (message) => {
          if (typeof message?.answer === 'string') {
            answer = message.answer.trim()
            if (!message?.done) onUpdate?.(answer)
          }
          if (message?.error) {
            settle(
              reject,
              createError(
                message.error === 'UNAUTHORIZED'
                  ? 'MODEL_LOGIN_REQUIRED'
                  : 'MODEL_GATEWAY_PROVIDER_ERROR',
                provider,
              ),
            )
            return
          }
          if (message?.done) {
            if (!answer) {
              settle(reject, createError('MODEL_GATEWAY_PROVIDER_ERROR', provider))
              return
            }
            settle(resolve, { answer, conversation: message.conversation ?? null })
          }
        }
        const handleDisconnect = () =>
          settle(reject, createError('MODEL_PROVIDER_PAGE_REQUIRED', provider))
        const handleAbort = () => {
          try {
            port.postMessage({ type: 'CANCEL_WEB_ACCOUNT_GENERATE' })
          } catch {
            // The provider page already disconnected.
          }
          settle(reject, createError('MODEL_GATEWAY_ABORTED', provider))
        }
        port.onMessage.addListener(handleMessage)
        port.onDisconnect.addListener(handleDisconnect)
        signal?.addEventListener('abort', handleAbort, { once: true })
        try {
          port.postMessage({
            type: 'GENERATE_WEB_ACCOUNT_TEXT',
            question,
            model,
            conversation: session.webAccountConversations?.[provider] ?? null,
          })
        } catch {
          settle(reject, createError('MODEL_PROVIDER_PAGE_REQUIRED', provider))
        }
      })
    },
  }
}
