const REQUEST_TIMEOUT_MS = 10 * 60 * 1000
const SETTLE_DELAY_MS = 1500
const SUBMIT_TIMEOUT_MS = 10 * 1000

function abortError() {
  return new DOMException('The operation was aborted', 'AbortError')
}

function readAnswer(element) {
  const clone = element.cloneNode(true)
  for (const unwanted of clone.querySelectorAll('button, nav, [data-testid="message_loading"]')) {
    unwanted.remove()
  }
  return clone.textContent?.trim() ?? ''
}

export function readEditorText(editor, placeholderSelector) {
  const clone = editor.cloneNode(true)
  if (placeholderSelector) {
    for (const placeholder of clone.querySelectorAll(placeholderSelector)) placeholder.remove()
  }
  return clone.textContent?.replace(/\uFEFF/g, '').trim() ?? ''
}

function waitForElement({ documentRoot, selector, signal, MutationObserverImpl, predicate }) {
  const findElement = () => {
    for (const element of documentRoot.querySelectorAll(selector)) {
      if (predicate(element)) return element
    }
    return null
  }
  const existing = findElement()
  if (existing) return Promise.resolve(existing)
  const { promise, resolve, reject } = Promise.withResolvers()
  const observer = new MutationObserverImpl(() => {
    const element = findElement()
    if (!element) return
    cleanup()
    resolve(element)
  })
  const timeout = setTimeout(() => {
    cleanup()
    reject(new Error('PROVIDER_UI_UNAVAILABLE'))
  }, SUBMIT_TIMEOUT_MS)
  const handleAbort = () => {
    cleanup()
    reject(abortError())
  }
  const cleanup = () => {
    observer.disconnect()
    clearTimeout(timeout)
    signal?.removeEventListener('abort', handleAbort)
  }
  observer.observe(documentRoot.body, { childList: true, subtree: true, attributes: true })
  signal?.addEventListener('abort', handleAbort, { once: true })
  if (signal?.aborted) handleAbort()
  return promise
}

export async function submitPageChat({
  editor,
  sendButton,
  sendButtonSelector,
  placeholderSelector,
  question,
  signal,
  documentRoot = document,
  MutationObserverImpl = globalThis.MutationObserver,
  isSendButtonReady = (button) =>
    !button?.disabled && button?.getAttribute('aria-disabled') !== 'true',
  insertInputEvent = (target, value, documentObject) => {
    target.dispatchEvent(
      new documentObject.defaultView.InputEvent('beforeinput', {
        inputType: 'insertText',
        data: value,
        bubbles: true,
        cancelable: true,
      }),
    )
  },
}) {
  if (signal?.aborted) throw abortError()
  if (readEditorText(editor, placeholderSelector)) throw new Error('PROVIDER_DRAFT_NOT_EMPTY')
  editor.focus()
  let inserted = false
  try {
    inserted = documentRoot.execCommand('insertText', false, question)
  } catch {
    // Use the provider editor's paste handler if direct insertion is unavailable.
  }
  if (!inserted) {
    const transfer = new DataTransfer()
    transfer.setData('text/plain', question)
    editor.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true }))
  }
  if (!readEditorText(editor, placeholderSelector).includes(question)) {
    throw new Error('PROVIDER_INPUT_FAILED')
  }
  sendButton ||= documentRoot.querySelector(sendButtonSelector)
  if (insertInputEvent && sendButton && !isSendButtonReady(sendButton)) {
    await insertInputEvent(editor, question, documentRoot)
    if (signal?.aborted) throw abortError()
  }
  if (!sendButton || !isSendButtonReady(sendButton)) {
    sendButton = await waitForElement({
      documentRoot,
      selector: sendButtonSelector,
      signal,
      MutationObserverImpl,
      predicate: isSendButtonReady,
    })
  }
  if (signal?.aborted) throw abortError()
  sendButton.click()
}

export async function waitForPageAnswer({
  documentRoot = document,
  answerSelector,
  stopButtonSelector,
  answerReady = (element) => Boolean(element),
  signal,
  onUpdate,
  MutationObserverImpl = globalThis.MutationObserver,
  setIntervalImpl = globalThis.setInterval,
  clearIntervalImpl = globalThis.clearInterval,
}) {
  const previousAnswers = [...documentRoot.querySelectorAll(answerSelector)].map(readAnswer)
  const initialAnswerCount = previousAnswers.length
  const initialAnswer = previousAnswers.at(-1) || ''
  let answer = ''
  let lastAnswer = ''
  let lastChangedAt = Date.now()
  let sawGenerating = false
  let ownedStopButton = null
  let settled = false
  let timeout
  const { promise, resolve, reject } = Promise.withResolvers()

  const cleanup = () => {
    observer.disconnect()
    clearIntervalImpl(timer)
    clearTimeout(timeout)
    signal?.removeEventListener('abort', handleAbort)
  }
  const finish = (callback, value) => {
    if (settled) return
    settled = true
    cleanup()
    callback(value)
  }
  const handleAbort = () => {
    ownedStopButton?.click()
    finish(reject, abortError())
  }
  const inspect = () => {
    const answers = [...documentRoot.querySelectorAll(answerSelector)]
    const currentAnswer = answers.at(-1)
    answer = currentAnswer ? readAnswer(currentAnswer) : ''
    const hasNewAnswer =
      answers.length > initialAnswerCount || (answers.length > 0 && answer !== initialAnswer)
    const stopButton = documentRoot.querySelector(stopButtonSelector)
    const generating = Boolean(stopButton)
    if (hasNewAnswer) ownedStopButton = stopButton
    if (!generating) ownedStopButton = null
    if (hasNewAnswer && answer !== lastAnswer) {
      lastAnswer = answer
      lastChangedAt = Date.now()
      onUpdate?.(answer)
    }
    if (hasNewAnswer && generating) sawGenerating = true
    if (
      hasNewAnswer &&
      answer &&
      answerReady(currentAnswer) &&
      !generating &&
      (!sawGenerating || Date.now() - lastChangedAt >= SETTLE_DELAY_MS)
    ) {
      finish(resolve, { answer })
    }
  }
  const observer = new MutationObserverImpl(inspect)
  observer.observe(documentRoot.body, { childList: true, subtree: true, characterData: true })
  const timer = setIntervalImpl(inspect, 250)
  timeout = setTimeout(() => finish(reject, new Error('PROVIDER_TIMEOUT')), REQUEST_TIMEOUT_MS)
  signal?.addEventListener('abort', handleAbort, { once: true })
  if (signal?.aborted) handleAbort()
  return promise
}
