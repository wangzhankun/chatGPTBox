export const WebAccountProvider = Object.freeze({
  qwen: 'qwen',
  deepseek: 'deepseek',
  doubao: 'doubao',
})

export const webAccountProviders = Object.freeze({
  [WebAccountProvider.qwen]: {
    origin: 'https://www.qianwen.com',
    loginPath: '/',
    hosts: new Set(['www.qianwen.com', 'qianwen.com']),
  },
  [WebAccountProvider.deepseek]: {
    origin: 'https://chat.deepseek.com',
    loginPath: '/sign_in',
    hosts: new Set(['chat.deepseek.com']),
  },
  [WebAccountProvider.doubao]: {
    origin: 'https://www.doubao.com',
    loginPath: '/chat/',
    hosts: new Set(['www.doubao.com', 'doubao.com']),
  },
})

export function getWebAccountProviderByHostname(hostname) {
  return Object.keys(webAccountProviders).find((provider) =>
    webAccountProviders[provider].hosts.has(hostname),
  )
}

export function getWebAccountLoginUrl(provider) {
  const definition = webAccountProviders[provider]
  if (!definition) throw new Error('Unsupported web account provider')
  return `${definition.origin}${definition.loginPath}?chatgptbox_notification=true`
}
