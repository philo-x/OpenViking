import { createContext } from 'react'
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

// Only the same-origin Studio clients may send the in-memory request token.
let active: { session: StudioSession; expired: () => void } | undefined
export function bindStudioSession(session: StudioSession, expired: () => void) {
  active = { session, expired }
  return () => {
    if (active?.session === session) active = undefined
  }
}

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
