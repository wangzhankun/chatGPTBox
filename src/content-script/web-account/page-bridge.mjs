import Browser from 'webextension-polyfill'
import { createDeepSeekPageAdapter } from './deepseek.mjs'
import { createQwenPageAdapter } from './qwen.mjs'
import { createDoubaoPageAdapter } from './doubao.mjs'

export const WEB_ACCOUNT_PROXY_PORT_PREFIX = 'chatgptbox-web-account:'

function createAdapter(provider) {
  if (provider === 'qwen') return createQwenPageAdapter()
  if (provider === 'deepseek') return createDeepSeekPageAdapter()
  if (provider === 'doubao') return createDoubaoPageAdapter()
  return null
}

export function registerWebAccountPageBridge({
  runtime = Browser.runtime,
  createPageAdapter = createAdapter,
} = {}) {
  runtime.onConnect.addListener((port) => {
    if (!port.name?.startsWith(WEB_ACCOUNT_PROXY_PORT_PREFIX)) return
    const [, provider] = port.name.split(':')
    const adapter = createPageAdapter(provider)
    if (!adapter?.isSupportedHost()) {
      port.disconnect()
      return
    }
    let controller = null
    let started = false
    const handleMessage = async (message) => {
      if (message?.type === 'CANCEL_WEB_ACCOUNT_GENERATE') {
        controller?.abort()
        return
      }
      if (
        started ||
        message?.type !== 'GENERATE_WEB_ACCOUNT_TEXT' ||
        typeof message.question !== 'string' ||
        !message.question.trim()
      ) {
        return
      }
      started = true
      controller = new AbortController()
      const requestSignal = controller.signal
      const cancelled = new Promise((resolve) => {
        requestSignal.addEventListener('abort', () => resolve(null), { once: true })
      })
      try {
        const login = await adapter.getLoginState()
        if (!login.loggedIn) throw new Error('UNAUTHORIZED')
        if (requestSignal.aborted) return
        const result = await Promise.race([
          adapter.generate({
            question: message.question,
            model: message.model,
            conversation: message.conversation,
            signal: requestSignal,
            onUpdate(update) {
              if (!requestSignal.aborted) {
                port.postMessage({ answer: update.answer, done: false })
              }
            },
          }),
          cancelled,
        ])
        if (requestSignal.aborted) return
        port.postMessage({
          answer: result.answer,
          conversation: {
            sessionId: result.sessionId ?? null,
            messageId: result.messageId ?? null,
            conversationId: result.conversationId ?? null,
          },
          done: true,
        })
      } catch (error) {
        if (!controller.signal.aborted) {
          try {
            port.postMessage({
              error: error?.message === 'UNAUTHORIZED' ? 'UNAUTHORIZED' : 'ERROR',
            })
          } catch {
            // The provider page port may already have disconnected.
          }
        }
      } finally {
        controller.abort()
      }
    }
    const handleDisconnect = () => {
      controller?.abort()
      port.onMessage.removeListener(handleMessage)
    }
    port.onMessage.addListener(handleMessage)
    port.onDisconnect.addListener(handleDisconnect)
  })
}
