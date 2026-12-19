// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://studio.example/"}
import { useContext } from 'react'
import type { ReactNode } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { AppShell } from '#/app/layouts/app-shell'
import { useAppConnection } from '#/features/connection/hooks/use-app-connection'
import { ovClient } from '#/shared/api/ov-client/index'
import axios from 'axios'
import {
  StudioAuthContext,
  attachStudioHeaders,
} from '#/features/connection/lib/studio-session'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { StudioLoginBoundary } from './studio-login'
import { NewPasswordField } from './studio-account-menu'
import { fetchServerHealth } from '#/features/connection/lib/health'

vi.mock('#/features/connection/lib/health', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  fetchServerHealth: vi.fn(),
}))
vi.mock('@tanstack/react-router', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  useRouterState: () => '/home',
  useNavigate: () => vi.fn(),
  Navigate: ({ to }: { to: string }) => <span>{to}</span>,
}))
vi.mock('#/app/layouts/studio-layout', () => ({
  StudioLayout: ({ children }: { children: ReactNode }) => (
    <main>{children}</main>
  ),
}))
vi.mock('react-i18next', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  useTranslation: () => ({ t: (key: string) => key }),
}))
const request = vi.fn()
const session = {
  role: 'user',
  user_id: 'alice',
  account_id: 'acme',
  csrf: 'test-csrf',
}
function respond(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), { status })
}
function Identity() {
  const { connection, connectionRole, studioMode } = useAppConnection()
  return (
    <span data-testid="identity">
      {[connection.userId, connectionRole, studioMode].join('/')}
    </span>
  )
}

function Workbench() {
  const auth = useContext(StudioAuthContext)
  return <div>{auth?.session ? auth.session.user_id : 'legacy'}</div>
}

function show() {
  return render(
    <StudioLoginBoundary>
      <Workbench />
    </StudioLoginBoundary>,
  )
}
beforeEach(() => {
  vi.mocked(fetchServerHealth).mockResolvedValue({
    auth_mode: 'api_key',
    studio_login: { default_account: 'acme' },
  })
  vi.stubGlobal('fetch', request)
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  request.mockReset()
  history.replaceState(null, '', '/')
})

it('allows new passwords of 6 to 256 characters', () => {
  render(<NewPasswordField />)
  const field = screen.getByLabelText('login.newPassword')
  expect(field.getAttribute('minlength')).toBe('6')
  expect(field.getAttribute('maxlength')).toBe('256')
})

it('leaves existing API key connections alone when the feature is disabled', async () => {
  vi.mocked(fetchServerHealth).mockResolvedValue({ auth_mode: 'api_key' })
  show()
  expect(await screen.findByText('legacy')).toBeTruthy()
  expect(request).not.toHaveBeenCalled()
})

it('mounts the original workbench after login without a key or onboarding', async () => {
  request
    .mockResolvedValueOnce(respond({}, 401))
    .mockResolvedValueOnce(respond(session))
  show()
  fireEvent.change(await screen.findByLabelText('login.user'), {
    target: { value: 'alice' },
  })
  fireEvent.change(screen.getByLabelText('login.password'), {
    target: { value: 'some password' },
  })
  fireEvent.click(screen.getByText('login.signIn'))
  expect(await screen.findByText('alice')).toBeTruthy()
  expect(JSON.parse(request.mock.calls[1][1].body)).toEqual({
    account_id: 'acme',
    user_id: 'alice',
    password: 'some password',
  })
  expect(request).toHaveBeenCalledTimes(2)
  for (const storage of [localStorage, sessionStorage]) {
    expect(storage.getItem('ov_console_connection')).toBeNull()
    expect(JSON.stringify(storage)).not.toContain(session.csrf)
    expect(JSON.stringify(storage)).not.toContain('some password')
  }
})

it('restores a session and sends the token only to same-origin clients without keys', async () => {
  request.mockResolvedValueOnce(respond(session))
  show()
  await screen.findByText('alice')
  const client = axios.create({
    baseURL: window.location.origin,
    adapter: async (config) => ({
      config,
      status: 200,
      statusText: 'OK',
      headers: {},
      data: config.headers.get('X-Studio-CSRF'),
    }),
  })
  attachStudioHeaders(client)
  expect((await client.get('/api/v1/fs/ls')).data).toBe('test-csrf')
  expect(
    (await client.get('https://other.example/api/v1/fs/ls')).data,
  ).toBeUndefined()
  expect(
    (await client.get('/api/v1/fs/ls', { headers: { 'X-API-Key': 'key' } }))
      .data,
  ).toBeUndefined()
})

it('still offers the API key entry when password login is enabled', async () => {
  request.mockResolvedValueOnce(respond({}, 401))
  show()
  fireEvent.click(await screen.findByText('login.useKey'))
  expect(await screen.findByText('legacy')).toBeTruthy()
})

it('mounts the full AppShell with the session identity and ignores stored credentials', async () => {
  const client = new QueryClient()
  client.setQueryData(['previous-user'], 'sensitive')
  request.mockResolvedValueOnce(respond(session))
  const previous = JSON.stringify({
    apiKey: 'previous-user-key',
    adminApiKey: 'root-key',
    userId: 'previous',
  })
  localStorage.setItem('ov_console_connection', previous)
  try {
    render(
      <QueryClientProvider client={client}>
        <StudioLoginBoundary>
          <AppShell>
            <Identity />
          </AppShell>
        </StudioLoginBoundary>
      </QueryClientProvider>,
    )
    expect((await screen.findByTestId('identity')).textContent).toBe(
      'alice/user/workbench',
    )
    expect(ovClient.getConnection()).toMatchObject({
      accountId: 'acme',
      userId: 'alice',
      adminApiKey: '',
      apiKey: '',
    })
    expect(localStorage.getItem('ov_console_connection')).toBe(previous)
    expect(client.getQueryData(['previous-user'])).toBeUndefined()
  } finally {
    localStorage.removeItem('ov_console_connection')
  }
})
