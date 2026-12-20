// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://studio.example/studio/"}
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
  bindStudioSession,
  selectChatKey,
  StudioAuthContext,
  studioChatFetch,
} from '#/features/connection/lib/studio-session'
import { AgentPanel } from '#/features/workbench/filesystem/components/agent-panel'
import { Thread } from './thread'
import { interruptChatSession, steerChatSession } from '../lib/api'
import { ovClient } from '#/shared/api/ov-client/index'
import '#/i18n'

vi.mock('#/features/connection/hooks/use-app-connection', () => ({
  useAppConnection: () => ({
    identityScopeKey: 'test',
    serverMode: 'api_key',
    serverHealth: { auth_mode: 'api_key' },
    connection: { baseUrl: window.location.origin },
  }),
}))
vi.mock('#/shared/ui/pixel-blast', () => ({ default: () => null }))

const session = {
  account_id: 'team',
  user_id: 'alice',
  role: 'user' as const,
  csrf: 'test-csrf',
}
const key = { id: 'first', name: 'Agent', prefix: 'test', revealable: true }
const credential = { id: key.id, api_key: 'test-chat-secret' }
const expired = vi.fn()
const request = vi.fn()
let interceptor: number
const dataHeaders: Headers[] = []
let unbind: () => void
let client: QueryClient

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn()
  unbind = bindStudioSession(session, expired)
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  ovClient.setConnection({ accountId: 'team', userId: 'alice' })
  dataHeaders.length = 0
  interceptor = ovClient.instance.interceptors.request.use((options) => {
    options.adapter = async (config) => {
      dataHeaders.push(
        new Headers(config.headers.toJSON() as Record<string, string>),
      )
      const result = config.url?.endsWith('/context')
        ? {
            messages: [
              {
                id: '1',
                role: 'user',
                parts: [{ type: 'text', text: 'Previous question' }],
              },
            ],
          }
        : config.url?.endsWith('/api/v1/sessions')
          ? []
          : { session_id: 'saved', commit_count: 0 }
      return {
        config,
        headers: {},
        status: 200,
        statusText: 'OK',
        data: { status: 'ok', result },
      }
    }
    return options
  })
  vi.stubGlobal('fetch', request)
  request.mockImplementation(async (url: string) => {
    if (url.endsWith('/keys')) return Response.json([key])
    if (url.endsWith('/reveal')) return Response.json(credential)
    if (url.endsWith('/stream'))
      return new Response(
        'data: {"event":"response","data":"Agent reply"}\n\n',
        {
          headers: { 'Content-Type': 'text/event-stream' },
        },
      )
    return Response.json({ status: 'ok' })
  })
})
afterEach(() => {
  cleanup()
  sessionStorage.clear()
  unbind()
  client.clear()
  ovClient.instance.interceptors.request.eject(interceptor)
  ovClient.clearConnection()
  vi.unstubAllGlobals()
  request.mockReset()
  expired.mockClear()
})

function view(panel: string, id?: string) {
  return (
    <QueryClientProvider client={client}>
      <StudioAuthContext.Provider value={{ session, logout: vi.fn() }}>
        {panel === 'Agent' ? (
          <AgentPanel
            initialSessionId={id}
            onOpenResource={vi.fn()}
            onSessionChange={vi.fn()}
            toolbarContainer={null}
          />
        ) : (
          <Thread sessionId={id ?? 'draft'} draft={!id} />
        )}
      </StudioAuthContext.Provider>
    </QueryClientProvider>
  )
}

function submit() {
  fireEvent.change(screen.getByRole('textbox'), {
    target: { value: 'question' },
  })
  fireEvent.click(screen.getByRole('button', { name: 'Send' }))
}

it.each(['Agent', 'Sessions'])(
  '%s automatically selects the only key and uses it only for chat',
  async (panel) => {
    const ui = render(view(panel, 'saved'))
    await screen.findByText('Previous question')
    await screen.findByRole('textbox')
    expect(document.body.textContent).not.toContain(credential.api_key)
    submit()
    await screen.findByText('Agent reply')
    await steerChatSession('saved', { message: 'follow up' })
    await interruptChatSession('saved')
    const posts = request.mock.calls.filter(([url]) =>
      /\/(stream|steer|interrupt)$/.test(url),
    )
    expect(posts).toHaveLength(3)
    for (const [, options] of posts) {
      expect(options).toMatchObject({
        mode: 'same-origin',
        credentials: 'omit',
        redirect: 'error',
      })
      expect(options.headers.get('X-API-Key')).toBe(credential.api_key)
      expect(options.headers.has('X-Studio-CSRF')).toBe(false)
    }
    expect(dataHeaders.length).toBeGreaterThan(0)
    for (const headers of dataHeaders) {
      expect(headers.get('X-Studio-CSRF')).toBe(session.csrf)
      expect(headers.has('X-API-Key')).toBe(false)
    }
    expect(ovClient.getConnection().apiKey).toBe('')
    expect(JSON.stringify([localStorage, sessionStorage])).not.toContain(
      credential.api_key,
    )
    ui.rerender(view(panel === 'Agent' ? 'Sessions' : 'Agent', 'saved'))
    expect(screen.getByRole('textbox')).toBeTruthy()
    expect(
      request.mock.calls.filter(([url]) => url.endsWith('/reveal')),
    ).toHaveLength(1)
  },
)

it('creates and selects a key only on request and warns about hash-only storage', async () => {
  request
    .mockResolvedValueOnce(Response.json([]))
    .mockResolvedValueOnce(Response.json(credential))
    .mockResolvedValueOnce(Response.json([{ ...key, revealable: false }]))
  render(view('Sessions'))
  fireEvent.click(await screen.findByText('Create and use API key'))
  await screen.findByRole('textbox')
  await screen.findByText(/cannot be restored automatically/)
  expect(request.mock.calls[1][1].body).toBe(
    JSON.stringify({ name: 'Studio Agent' }),
  )
  expect(dataHeaders).toHaveLength(0)
  submit()
  await screen.findByText('Agent reply')
  expect(request.mock.calls.some(([url]) => url.endsWith('/reveal'))).toBe(
    false,
  )
})

it.each(['Agent', 'Sessions'])(
  '%s reports a rejected key and reopens setup without logging out',
  async (panel) => {
    selectChatKey(session, credential)
    render(view(panel, 'saved'))
    await screen.findByText('Previous question')
    request.mockResolvedValueOnce(new Response('revoked', { status: 401 }))
    submit()
    await waitFor(() =>
      expect(screen.getByRole('alert').textContent).toContain('revoked'),
    )
    await screen.findByText('Select a chat key')
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(expired).not.toHaveBeenCalled()
  },
)

it('refuses to forward a selection to another origin, user, or login', async () => {
  const current = ovClient.getConnection()
  const url = '/bot/v1/chat/stream'
  selectChatKey(session, credential)
  const send = studioChatFetch(current)
  await expect(send('https://other.example' + url)).rejects.toMatchObject({
    status: 401,
  })
  await expect(
    studioChatFetch({ ...current, userId: 'other' })(url),
  ).rejects.toMatchObject({ status: 401 })
  unbind()
  unbind = bindStudioSession({ ...session }, expired)
  selectChatKey(session, credential)
  await expect(send(url)).rejects.toMatchObject({ status: 401 })
  await expect(studioChatFetch(current)(url)).rejects.toMatchObject({
    status: 401,
  })
  expect(request).not.toHaveBeenCalled()
})

it('keeps history accessible when VikingBot is disabled', async () => {
  request.mockResolvedValueOnce(new Response('Bot offline', { status: 503 }))
  render(view('Agent', 'saved'))
  await screen.findByText('Previous question')
  expect(screen.getByText('Bot offline')).toBeTruthy()
  expect(screen.queryByRole('textbox')).toBeNull()
})

it('shows a real proxy error without discarding the selected key', async () => {
  selectChatKey(session, credential)
  render(view('Agent', 'saved'))
  await screen.findByText('Previous question')
  request.mockResolvedValueOnce(
    new Response(
      'data: {"event":"error","data":{"error":"Bot unavailable"}}\n\n',
      {
        headers: { 'Content-Type': 'text/event-stream' },
      },
    ),
  )
  submit()
  await waitFor(() =>
    expect(screen.getByRole('alert').textContent).toContain('Bot unavailable'),
  )
  expect(screen.getByRole('textbox')).toBeTruthy()
  expect(screen.getByRole('combobox')).toBeTruthy()
})

it('switches between keys, restores only the saved ID after reload and handles deletion', async () => {
  const second = { ...key, id: 'second', name: 'Work' }
  let keys = [key, second]
  request.mockImplementation(async (url: string) => {
    if (url.endsWith('/keys')) return Response.json(keys)
    if (url.endsWith('/reveal'))
      return Response.json({
        api_key: url.includes('/second/')
          ? 'second-secret'
          : credential.api_key,
      })
    return Response.json({ status: 'ok' })
  })
  const ui = render(view('Sessions'))
  const select = await screen.findByRole('combobox')
  expect(screen.queryByRole('textbox')).toBeNull()
  fireEvent.change(select, { target: { value: 'first' } })
  await screen.findByRole('textbox')
  fireEvent.change(select, { target: { value: 'second' } })
  await waitFor(() =>
    expect((select as HTMLSelectElement).value).toBe('second'),
  )
  expect(JSON.stringify(sessionStorage)).not.toContain('second-secret')
  ui.unmount()
  unbind()
  unbind = bindStudioSession(session, expired)
  const next = render(view('Agent'))
  await screen.findByRole('textbox')
  await interruptChatSession('saved')
  expect(request.mock.calls.at(-1)?.[1].headers.get('X-API-Key')).toBe(
    'second-secret',
  )
  next.unmount()
  unbind()
  keys = [key]
  unbind = bindStudioSession(session, expired)
  render(view('Sessions'))
  await screen.findByText('Select a chat key')
  expect(screen.queryByRole('textbox')).toBeNull()
})

it('does not reveal or create a hash-only key on refresh', async () => {
  selectChatKey(session, credential)
  unbind()
  unbind = bindStudioSession(session, expired)
  request.mockResolvedValueOnce(Response.json([{ ...key, revealable: false }]))
  render(view('Sessions'))
  await screen.findByText('Create and use API key')
  expect(screen.queryByRole('textbox')).toBeNull()
  expect(request).toHaveBeenCalledTimes(1)
  expect(request.mock.calls[0][1].method).toBe('GET')
})

it('does not restore the choice of another tenant with the same user and key IDs', async () => {
  const other = { ...session, account_id: 'other' }
  unbind()
  unbind = bindStudioSession(other, expired)
  selectChatKey(other, credential)
  unbind()
  unbind = bindStudioSession(session, expired)
  request.mockResolvedValueOnce(Response.json([key, { ...key, id: 'second' }]))
  render(view('Sessions'))
  await screen.findByText('Select a chat key')
  expect(request).toHaveBeenCalledTimes(1)
})
