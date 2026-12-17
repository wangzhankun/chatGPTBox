import { getWebAccountProviderByHostname } from './providers.mjs'
import { submitPageChat, waitForPageAnswer } from './page-chat.mjs'

export const answerSelector =
  '[data-testid="receive_message"][data-message-role="assistant"] [data-testid="message_text_content"]'
const stopButtonSelector =
  '[data-testid="chat_input_local_break_button"], [data-testid="chat_input_stop_button"], [aria-label="停止回答"], [aria-label="停止生成"]'

export function isAnswerReady(answer) {
  return answer?.getAttribute('data-streaming') !== 'true'
}

export function createDoubaoPageAdapter() {
  return {
    provider: 'doubao',
    isSupportedHost: () => getWebAccountProviderByHostname(location.hostname) === 'doubao',
    async getLoginState() {
      return { loggedIn: !document.querySelector('[data-testid="to_login_button"]') }
    },
    async generate({ question, signal, onUpdate }) {
      const editor = document.querySelector('.ProseMirror[contenteditable="true"]')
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
        sendButtonSelector:
          '#flow-end-msg-send, [data-testid="chat_input_send_button"], [data-chat-action="send"]',
        isSendButtonReady: (button) =>
          !button.disabled && button.getAttribute('aria-disabled') !== 'true',
        question,
        signal,
      })
      const result = await answerPromise
      return { ...result, conversationId: location.pathname.match(/\/chat\/([^/]+)/)?.[1] ?? null }
    },
  }
}
