import { createContext, useContext, useSyncExternalStore } from 'react'
import type { AxiosInstance } from 'axios'

export type StudioSession = {
  account_id: string
  user_id: string
  role: 'user' | 'admin'
  csrf: string
}

export type StudioAuth = {
  session?: StudioSession
  health?: Record<string, unknown>
  logout: () => void
}
export const StudioAuthContext = createContext<StudioAuth | null>(null)

export type PersonalKey = {
  id: string
  name: string | null
  prefix: string
  created_at: string | null
  revealable: boolean
}

type ChatKey = { id: string; api_key: string }
type Binding = {
  session: StudioSession
  expired: () => void
  chatKey?: ChatKey
  keys?: PersonalKey[]
  restored?: boolean
}
let active: Binding | undefined
const listeners = new Set<() => void>()

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function bindStudioSession(session: StudioSession, expired: () => void) {
  const binding: Binding = { session, expired }
  active = binding
  listeners.forEach((notify) => notify())
  return () => {
    if (active !== binding) return
    active = undefined
    listeners.forEach((notify) => notify())
  }
}

// Only expose the selection to React. The credential lives in this tab until
// the login ends and never enters the saved connection or the shared SDK.
export function useStudioChatAccess() {
  const session = useContext(StudioAuthContext)?.session
  const keyId = useSyncExternalStore(
    subscribe,
    () => (active?.session === session ? active?.chatKey?.id : undefined),
    () => undefined,
  )
  const keys = useSyncExternalStore(
    subscribe,
    () => (active?.session === session ? active?.keys : undefined),
    () => undefined,
  )
  return { session, keyId, keys }
}

function preference(session: StudioSession) {
  return (
    'studio.chatKey.' + JSON.stringify([session.account_id, session.user_id])
  )
}

export function updateChatKeys(session: StudioSession, keys: PersonalKey[]) {
  if (active?.session !== session) return
  active.keys = keys
  listeners.forEach((notify) => notify())
}

export async function loadChatKeys(
  session: StudioSession,
  signal?: AbortSignal,
) {
  const binding = active
  if (!binding || binding.session !== session) return
  const previous = binding.keys
  const keys = await studioRequest<PersonalKey[]>(authPath + '/keys', {
    session,
    signal,
  })
  if (signal?.aborted || active !== binding || previous !== binding.keys) return
  if (binding.chatKey && !keys.some((k) => k.id === binding.chatKey?.id)) {
    updateChatKeys(session, keys)
    selectChatKey(session)
    return
  }
  if (binding.restored) return updateChatKeys(session, keys)
  let saved: string | null = null
  try {
    saved = sessionStorage.getItem(preference(session))
  } catch {
    // Storage may be blocked. In-memory selection still works.
  }
  const key = saved
    ? keys.find((k) => k.id === saved)
    : keys.length === 1
      ? keys[0]
      : undefined
  const stale = () =>
    signal?.aborted ||
    active !== binding ||
    binding.restored ||
    binding.keys !== previous
  if (key?.revealable) {
    try {
      const { api_key } = await studioRequest<{ api_key: string }>(
        authPath + '/keys/' + key.id + '/reveal',
        { session, signal, body: {} },
      )
      if (stale()) return
      selectChatKey(session, { id: key.id, api_key })
    } catch (error) {
      if (stale()) return
      selectChatKey(session)
      updateChatKeys(session, keys)
      throw error
    }
  } else {
    binding.restored = true
    if (saved && !key) selectChatKey(session)
  }
  updateChatKeys(session, keys)
}

export function selectChatKey(session: StudioSession, key?: ChatKey) {
  if (active?.session !== session) return
  active.chatKey = key
  active.restored = true
  try {
    if (key) sessionStorage.setItem(preference(session), key.id)
    else sessionStorage.removeItem(preference(session))
  } catch {
    // Never fall back to persisting the credential.
  }
  listeners.forEach((notify) => notify())
}

export function copyChatKey(
  session: StudioSession,
  copy: (value: string) => Promise<void>,
) {
  if (active?.session !== session || !active.chatKey)
    return Promise.reject(new StudioError(401))
  return copy(active.chatKey.api_key)
}

export function studioChatFetch(connection: {
  accountId: string
  userId: string
}): typeof fetch {
  const binding = active
  if (!binding) return fetch
  const { session, chatKey } = binding
  return async (input, init) => {
    const url = new URL(
      input instanceof Request ? input.url : input,
      window.location.origin,
    )
    if (
      url.origin !== window.location.origin ||
      !url.pathname.startsWith('/bot/v1/') ||
      !chatKey?.api_key ||
      active !== binding ||
      binding.chatKey !== chatKey ||
      session.account_id !== connection.accountId ||
      session.user_id !== connection.userId
    ) {
      throw new StudioError(401)
    }
    const headers = new Headers(init?.headers)
    headers.set('X-API-Key', chatKey.api_key)
    const response = await fetch(input, {
      ...init,
      headers,
      mode: 'same-origin',
      credentials: 'omit',
      redirect: 'error',
    })
    if (
      response.status === 401 &&
      active === binding &&
      binding.chatKey === chatKey
    ) {
      binding.keys = undefined
      selectChatKey(session)
    }
    return response
  }
}

// Only the same-origin Studio clients may send the in-memory request token.
function studioHeaders(baseUrl: string, path = ''): Record<string, string> {
  if (
    !active ||
    new URL(path, new URL(baseUrl, window.location.origin)).origin !==
      window.location.origin
  )
    return {}
  return { 'X-Studio-CSRF': active.session.csrf }
}

export function attachStudioHeaders(client: AxiosInstance) {
  client.interceptors.request.use((config) => {
    if (
      active &&
      !config.headers.has('X-API-Key') &&
      !config.headers.has('Authorization')
    ) {
      config.headers.set(
        studioHeaders(config.baseURL || window.location.origin, config.url),
      )
    }
    return config
  })
  client.interceptors.response.use(undefined, (error) => {
    if (
      active &&
      error.response?.status === 401 &&
      error.config?.headers?.get?.('X-Studio-CSRF') === active.session.csrf
    )
      active.expired()
    return Promise.reject(error)
  })
}

export const authPath = '/api/v1/studio-auth'

export class StudioError extends Error {
  constructor(readonly status: number) {
    super(String(status))
  }
}

export async function studioRequest<T>(
  path: string,
  options: {
    method?: 'GET' | 'PATCH' | 'POST' | 'DELETE'
    body?: object
    session?: StudioSession
    key?: string
    signal?: AbortSignal
  } = {},
): Promise<T> {
  const { body, session, key, signal } = options
  const headers = new Headers()
  if (body) headers.set('Content-Type', 'application/json')
  if (key) headers.set('X-API-Key', key)
  else if (session) headers.set('X-Studio-CSRF', session.csrf)
  const response = await fetch(path, {
    method: options.method ?? (body ? 'POST' : 'GET'),
    body: body ? JSON.stringify(body) : undefined,
    mode: 'same-origin',
    credentials: key ? 'omit' : 'same-origin',
    redirect: 'error',
    cache: 'no-store',
    headers,
    signal,
  })
  if (!response.ok) {
    if (response.status === 401 && session && active?.session === session)
      active.expired()
    throw new StudioError(response.status)
  }
  return (response.status === 204 ? undefined : await response.json()) as T
}
