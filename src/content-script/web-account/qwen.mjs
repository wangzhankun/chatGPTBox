import { getWebAccountProviderByHostname } from './providers.mjs'
import { submitPageChat, waitForPageAnswer } from './page-chat.mjs'

const editorSelector = '[data-slate-editor="true"]'
export const answerSelector = '.answer-common-card .qk-markdown'
const stopButtonSelector =
  '[data-session-switch-target="cancel-query"], [aria-label="停止回答"], [aria-label="停止生成"]'

export function isAnswerReady(answer) {
  return answer?.classList.contains('qk-markdown-complete') ?? false
}

export function createQwenPageAdapter() {
  return {
    provider: 'qwen',
    isSupportedHost: () => getWebAccountProviderByHostname(location.hostname) === 'qwen',
    async getLoginState() {
      const loginButton = Array.from(document.querySelectorAll('button')).find(
        (button) => button.textContent?.trim() === '登录',
      )
      return { loggedIn: !loginButton && Boolean(document.querySelector(editorSelector)) }
    },
    async generate({ question, signal, onUpdate }) {
      const editor = document.querySelector(editorSelector)
      if (!editor) throw new Error('PROVIDER_UI_UNAVAILABLE')
      const answerPromise = waitForPageAnswer({
        answerSelector,
        stopButtonSelector,
        answerReady: isAnswerReady,
        signal,
        onUpdate,
      })
      await submitPageChat({
        editor,
        sendButtonSelector: '[data-session-switch-target="send-query"], [aria-label="发送消息"]',
        isSendButtonReady: (button) => !button.disabled,
        placeholderSelector: '[data-slate-placeholder="true"]',
        question,
        signal,
      })
      const result = await answerPromise
      return { ...result, sessionId: location.pathname.match(/\/chat\/([^/]+)/)?.[1] ?? null }
    },
  }
}
