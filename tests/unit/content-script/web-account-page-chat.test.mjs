import assert from 'node:assert/strict'
import { test } from 'node:test'
import { JSDOM } from 'jsdom'
import {
  readEditorText,
  submitPageChat,
  waitForPageAnswer,
} from '../../../src/content-script/web-account/page-chat.mjs'
import {
  answerSelector as qwenAnswerSelector,
  isAnswerReady as isQwenAnswerReady,
} from '../../../src/content-script/web-account/qwen.mjs'
import {
  answerSelector as doubaoAnswerSelector,
  isAnswerReady as isDoubaoAnswerReady,
} from '../../../src/content-script/web-account/doubao.mjs'

test('page chat submits through the provider editor without replacing a draft', async () => {
  const dom = new JSDOM('<div contenteditable="true"></div><button></button>')
  const { document } = dom.window
  const editor = document.querySelector('div')
  const sendButton = document.querySelector('button')
  let sent = false
  document.execCommand = (_command, _showUI, value) => {
    editor.textContent = value
    return true
  }
  sendButton.click = () => {
    sent = true
  }
  await submitPageChat({ editor, sendButton, question: 'question', documentRoot: document })
  assert.equal(sent, true)
  editor.textContent = 'existing draft'
  await assert.rejects(
    submitPageChat({ editor, sendButton, question: 'new', documentRoot: document }),
    { message: 'PROVIDER_DRAFT_NOT_EMPTY' },
  )
})

test('page chat ignores Slate placeholders but preserves real zero-width drafts', () => {
  const dom = new JSDOM(
    '<div data-slate-editor="true"><span data-slate-zero-width="n">\uFEFF<br></span>' +
      '<span data-slate-placeholder="true">Ask anything</span></div>',
  )
  const editor = dom.window.document.querySelector('div')
  assert.equal(readEditorText(editor, '[data-slate-placeholder="true"]'), '')
  editor.querySelector('[data-slate-placeholder]').remove()
  editor.querySelector('[data-slate-zero-width]').textContent = 'draft'
  assert.equal(readEditorText(editor, '[data-slate-placeholder="true"]'), 'draft')
})

test('page chat waits for a send button rendered after editor input', async () => {
  const dom = new JSDOM('<main><div contenteditable="true"></div></main>')
  const { document } = dom.window
  const editor = document.querySelector('div')
  let sent = false
  document.execCommand = (_command, _showUI, value) => {
    editor.textContent = value
    const button = document.createElement('button')
    button.id = 'send'
    button.click = () => {
      sent = true
    }
    document.querySelector('main').append(button)
    return true
  }
  await submitPageChat({
    editor,
    sendButtonSelector: '#send',
    question: 'question',
    documentRoot: document,
    MutationObserverImpl: dom.window.MutationObserver,
  })
  assert.equal(sent, true)
})

test('page chat waits until a provider enables its existing send button', async () => {
  const dom = new JSDOM('<div contenteditable="true"></div><button disabled></button>')
  const { document } = dom.window
  const editor = document.querySelector('div')
  const button = document.querySelector('button')
  let sent = false
  button.click = () => {
    sent = true
  }
  document.execCommand = (_command, _showUI, value) => {
    editor.textContent = value
    return true
  }
  const pending = submitPageChat({
    editor,
    sendButtonSelector: 'button',
    question: 'question',
    documentRoot: document,
    MutationObserverImpl: dom.window.MutationObserver,
  })
  button.disabled = false
  button.setAttribute('aria-label', 'ready')
  await pending
  assert.equal(sent, true)
})

test('page chat emits beforeinput when direct insertion leaves the editor disabled', async () => {
  const dom = new JSDOM(
    '<div contenteditable="true"></div><button disabled aria-disabled="true"></button>',
  )
  const { document } = dom.window
  const editor = document.querySelector('div')
  const button = document.querySelector('button')
  let sent = false
  document.execCommand = (_command, _showUI, value) => {
    editor.textContent = value
    return true
  }
  editor.addEventListener('beforeinput', (event) => {
    editor.textContent = event.data
    button.disabled = false
    button.setAttribute('aria-disabled', 'false')
  })
  button.click = () => {
    sent = true
  }
  const pending = submitPageChat({
    editor,
    sendButton: button,
    question: 'question',
    documentRoot: document,
    isSendButtonReady: (candidate) =>
      !candidate.disabled && candidate.getAttribute('aria-disabled') !== 'true',
  })
  await Promise.resolve()
  assert.equal(button.disabled, false)
  await pending
  assert.equal(sent, true)
})

test('page chat does not send an inserted question after cancellation', async () => {
  const dom = new JSDOM('<div contenteditable="true"></div><button></button>')
  const { document } = dom.window
  const editor = document.querySelector('div')
  let sent = false
  const controller = new AbortController()
  document.execCommand = (_command, _showUI, value) => {
    editor.textContent = value
    controller.abort()
    return true
  }
  document.querySelector('button').click = () => {
    sent = true
  }
  await assert.rejects(
    submitPageChat({
      editor,
      sendButton: document.querySelector('button'),
      question: 'question',
      signal: controller.signal,
      documentRoot: document,
    }),
    { name: 'AbortError' },
  )
  assert.equal(sent, false)
})

test('page chat reports only new answer text and completes after generation stops', async () => {
  const dom = new JSDOM(
    '<main><div class="answer">Previous</div><button class="stop"></button></main>',
  )
  const { document } = dom.window
  const updates = []
  const pending = waitForPageAnswer({
    documentRoot: document,
    answerSelector: '.answer',
    stopButtonSelector: '.stop',
    onUpdate: (answer) => updates.push(answer),
    MutationObserverImpl: dom.window.MutationObserver,
  })
  const answer = document.createElement('div')
  answer.className = 'answer'
  answer.textContent = 'Current'
  document.querySelector('main').append(answer)
  await new Promise((resolve) => setTimeout(resolve, 0))
  document.querySelector('.stop').remove()
  assert.deepEqual(await pending, { answer: 'Current' })
  assert.deepEqual(updates, ['Current'])
})

test('page chat cancellation never stops an unrelated generation', async () => {
  const dom = new JSDOM(
    '<main><div class="answer">Previous</div><button class="stop"></button></main>',
  )
  const { document } = dom.window
  const controller = new AbortController()
  let clicked = false
  document.querySelector('.stop').click = () => {
    clicked = true
  }
  const pending = waitForPageAnswer({
    documentRoot: document,
    answerSelector: '.answer',
    stopButtonSelector: '.stop',
    signal: controller.signal,
    MutationObserverImpl: dom.window.MutationObserver,
  })
  controller.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  assert.equal(clicked, false)
})

test('page chat cancellation clicks only the stop control observed with its answer', async () => {
  const dom = new JSDOM('<main><div class="answer">Previous</div></main>')
  const { document } = dom.window
  const controller = new AbortController()
  let clicked = false
  const pending = waitForPageAnswer({
    documentRoot: document,
    answerSelector: '.answer',
    stopButtonSelector: '.stop',
    signal: controller.signal,
    MutationObserverImpl: dom.window.MutationObserver,
  })
  const answer = document.createElement('div')
  answer.className = 'answer'
  answer.textContent = 'Current'
  document.querySelector('main').append(answer)
  const stop = document.createElement('button')
  stop.className = 'stop'
  stop.click = () => {
    clicked = true
  }
  document.querySelector('main').append(stop)
  await new Promise((resolve) => setTimeout(resolve, 0))
  controller.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  assert.equal(clicked, true)
})

test('page chat waits for stable answer text after generation has stopped', async (t) => {
  const dom = new JSDOM('<main><div class="answer">Previous</div></main>')
  const { document } = dom.window
  let now = 0
  let inspectInterval
  t.mock.method(Date, 'now', () => now)
  const pending = waitForPageAnswer({
    documentRoot: document,
    answerSelector: '.answer',
    stopButtonSelector: '.stop',
    MutationObserverImpl: dom.window.MutationObserver,
    setIntervalImpl: (callback) => {
      inspectInterval = callback
      return 1
    },
    clearIntervalImpl: () => {},
  })
  const answer = document.createElement('div')
  answer.className = 'answer'
  answer.textContent = 'Current'
  document.querySelector('main').append(answer)
  await new Promise((resolve) => setTimeout(resolve, 0))
  now = 1499
  inspectInterval()
  assert.equal(
    await Promise.race([pending.then(() => 'done'), Promise.resolve('pending')]),
    'pending',
  )
  now = 1500
  inspectInterval()
  assert.deepEqual(await pending, { answer: 'Current' })
})

test('Qwen answer selection excludes other content and requires completed Markdown', () => {
  const dom = new JSDOM(
    '<main><div class="answer-common-card"><div class="qk-markdown qk-markdown-complete">Previous</div></div>' +
      '<div data-slate-editor="true"><span data-slate-placeholder="true">Ask</span>\uFEFF</div>' +
      '<button data-session-switch-target="send-query"></button></main>',
  )
  const answers = dom.window.document.querySelectorAll(qwenAnswerSelector)
  assert.equal(answers.length, 1)
  assert.equal(answers[0].textContent, 'Previous')
  assert.equal(isQwenAnswerReady(answers[0]), true)
  answers[0].classList.remove('qk-markdown-complete')
  assert.equal(isQwenAnswerReady(answers[0]), false)
})

test('provider answer selectors exclude Doubao user messages and action bars', () => {
  const dom = new JSDOM(
    '<main><div data-testid="receive_message" data-message-role="user">' +
      '<div data-testid="message_text_content">User question</div></div>' +
      '<div data-testid="receive_message" data-message-role="assistant">' +
      '<div data-testid="message_text_content" data-streaming="false">Assistant answer</div>' +
      '<div data-foundation-type="receive-message-action-bar"><button>Copy</button></div></div></main>',
  )
  const answers = dom.window.document.querySelectorAll(doubaoAnswerSelector)
  assert.equal(answers.length, 1)
  assert.equal(answers[0].textContent, 'Assistant answer')
  assert.equal(isDoubaoAnswerReady(answers[0]), true)
  answers[0].setAttribute('data-streaming', 'true')
  assert.equal(isDoubaoAnswerReady(answers[0]), false)
})
