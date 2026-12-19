// @vitest-environment jsdom
import { StudioAccountMenu } from './studio-account-menu'
import { StudioSettingsMenu } from '#/features/connection/components/studio-settings-menu'
import { StudioAuthContext } from '#/features/connection/lib/studio-session'
import { readPreferredMode } from '#/features/connection/lib/studio-mode'
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  connection: {
    baseUrl: 'http://service.test',
    accountId: 'team',
    userId: 'alice',
    apiKey: 'user-key',
    adminApiKey: 'root-key',
  },
  activateProfile: vi.fn(),
  changeLanguage: vi.fn(),
  setTheme: vi.fn(),
  role: 'root',
}))
vi.mock('#/features/connection/hooks/use-app-connection', () => ({
  useAppConnection: () => ({
    connection: state.connection,
    profiles: [
      { id: 'active', name: 'Alice', connection: state.connection },
      {
        id: 'other',
        name: 'Bob',
        connection: { ...state.connection, userId: 'bob' },
      },
    ],
    activeProfileId: 'active',
    activateProfile: state.activateProfile,
    serverMode: 'api_key',
    connectionRole: state.role,
  }),
}))
vi.mock('react-i18next', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: 'en', changeLanguage: state.changeLanguage },
  }),
}))
vi.mock('next-themes', () => ({
  useTheme: () => ({ setTheme: state.setTheme, resolvedTheme: 'light' }),
}))
vi.mock('@tanstack/react-router', () => ({
  Link: ({
    to,
    children,
    ...props
  }: {
    to: string
    children: React.ReactNode
    onClick?: React.MouseEventHandler<HTMLAnchorElement>
    className?: string
  }) => (
    <a href={to} {...props}>
      {children}
    </a>
  ),
}))
beforeEach(() => {
  localStorage.clear()
  state.connection.apiKey = 'user-key'
  state.connection.userId = 'alice'
  state.role = 'root'
  vi.clearAllMocks()
})
afterEach(cleanup)
function openMenu(canManage = true, managementMode = false) {
  render(
    <StudioSettingsMenu
      canManage={canManage}
      managementMode={managementMode}
    />,
  )
  fireEvent.click(screen.getByRole('button', { name: 'studioSettings.open' }))
}
it('shows saved local connections and preferences without exposing credentials', () => {
  openMenu()
  const profiles = within(
    screen.getByRole('group', { name: 'studioSettings.connections' }),
  )
  expect(
    profiles
      .getByRole('button', { name: /Alice/ })
      .getAttribute('aria-pressed'),
  ).toBe('true')
  expect(profiles.getByRole('button', { name: /Bob/ })).toBeTruthy()
  expect(
    screen
      .getByRole('button', { name: 'studioSettings.open' })
      .getAttribute('title'),
  ).toBe('alice')
  expect(screen.getByRole('button', { name: 'apiKey.title' })).toBeTruthy()
  expect(screen.queryByRole('switch')).toBeNull()
  expect(document.body.textContent).not.toContain('user-key')
  expect(document.body.textContent).not.toContain('root-key')
  expect(state.activateProfile).not.toHaveBeenCalled()
})
it('keeps private settings out of the profile menu', async () => {
  const session = {
    account_id: 'team',
    user_id: 'alice',
    role: 'user' as const,
    csrf: 'csrf',
  }
  const request = vi
    .fn()
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
  const logout = vi.fn()
  vi.stubGlobal('fetch', request)
  try {
    render(
      <StudioAuthContext.Provider value={{ session, logout }}>
        <StudioSettingsMenu canManage={false} managementMode={false} />
      </StudioAuthContext.Provider>,
    )
    expect(screen.queryByText('login.personal')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'studioSettings.open' }))
    expect(screen.getByText('studioSettings.language')).toBeTruthy()
    expect(screen.getByText('studioSettings.theme')).toBeTruthy()
    expect(request).not.toHaveBeenCalled()
    expect(screen.queryByText('login.personal')).toBeNull()
    expect(screen.queryByText('login.change')).toBeNull()
    fireEvent.click(screen.getByText('login.signOut'))
    await vi.waitFor(() => expect(logout).toHaveBeenCalledOnce())
  } finally {
    vi.unstubAllGlobals()
  }
})
it('activates a saved connection and closes the preferences menu', () => {
  openMenu()
  fireEvent.click(screen.getByRole('button', { name: /Bob/ }))
  expect(state.activateProfile).toHaveBeenCalledWith('other')
  expect(
    screen.queryByRole('group', { name: 'studioSettings.connections' }),
  ).toBeNull()
})
it.each([
  [false, '/connections/new', '/settings'],
  [true, '/admin/connections/new', '/admin/settings'],
] as const)(
  'keeps connection routes within the current management=%s surface',
  (managementMode, addPath, managePath) => {
    openMenu(true, managementMode)
    expect(
      screen
        .getByRole('link', { name: 'studioSettings.addConnection' })
        .getAttribute('href'),
    ).toBe(addPath)
    expect(
      screen
        .getByRole('link', { name: 'studioSettings.manageConnections' })
        .getAttribute('href'),
    ).toBe(managePath)
  },
)
it.each([
  ['root', true, 'studioSettings.root'],
  ['admin', true, 'studioSettings.accountAdmin'],
  ['root', false, 'alice'],
  ['user', false, 'alice'],
] as const)(
  'shows the active namespace for %s with management=%s',
  (role, managementMode, label) => {
    state.role = role
    render(
      <StudioSettingsMenu
        canManage={role !== 'user'}
        managementMode={managementMode}
      />,
    )
    const trigger = screen.getByRole('button', { name: 'studioSettings.open' })
    expect(trigger.getAttribute('title')).toBe(label)
    expect(Boolean(screen.queryByText('AL'))).toBe(!managementMode)
  },
)
it('updates the user avatar and name when the workbench identity changes', () => {
  const view = render(<StudioSettingsMenu canManage managementMode={false} />)
  expect(screen.getByText('AL')).toBeTruthy()
  state.connection.userId = 'bob'
  view.rerender(<StudioSettingsMenu canManage managementMode={false} />)
  expect(screen.getByText('BO')).toBeTruthy()
  expect(
    screen
      .getByRole('button', { name: 'studioSettings.open' })
      .getAttribute('title'),
  ).toBe('bob')
  expect(screen.queryByText('alice')).toBeNull()
})
it('shows Root rather than a stale User ID when a Root connection has no data identity', () => {
  state.connection.apiKey = ''
  render(<StudioSettingsMenu canManage managementMode={false} />)
  expect(
    screen
      .getByRole('button', { name: 'studioSettings.open' })
      .getAttribute('title'),
  ).toBe('studioSettings.root')
  expect(screen.queryByText('alice')).toBeNull()
})
it('persists the default entry and keeps language and appearance controls together', () => {
  openMenu()
  const entries = within(
    screen.getByRole('group', { name: 'studioSettings.defaultEntry' }),
  )
  expect(
    entries
      .getByRole('button', { name: 'studioSettings.workbench' })
      .getAttribute('aria-pressed'),
  ).toBe('true')
  fireEvent.click(
    entries.getByRole('button', { name: 'studioSettings.workbench' }),
  )
  expect(readPreferredMode(state.connection, 'active')).toBe('workbench')
  fireEvent.click(screen.getByRole('button', { name: '中文' }))
  expect(state.changeLanguage).toHaveBeenCalledWith('zh-CN')
  fireEvent.click(screen.getByRole('button', { name: 'studioSettings.dark' }))
  expect(state.setTheme).toHaveBeenCalledWith('dark')
})
it('requires a data identity before choosing workbench as the default', () => {
  state.connection.apiKey = ''
  openMenu()
  expect(screen.queryByText('Root')).toBeNull()
  expect(
    screen
      .getByRole('button', { name: 'studioSettings.workbench' })
      .hasAttribute('disabled'),
  ).toBe(true)
})
it('does not offer administration preferences to a user connection', () => {
  openMenu(false)
  expect(
    screen.queryByRole('group', { name: 'studioSettings.defaultEntry' }),
  ).toBeNull()
  expect(
    screen
      .getByRole('link', { name: 'studioSettings.manageConnections' })
      .getAttribute('href'),
  ).toBe('/settings')
})

it('loads named keys on tab selection and reveals only the selected key', async () => {
  const session = {
    account_id: 'team',
    user_id: 'alice',
    role: 'user' as const,
    csrf: 'csrf',
  }
  const request = vi
    .fn()
    .mockResolvedValueOnce(
      Response.json([
        { id: 'first', name: 'SDK', prefix: 'abc', revealable: true },
        { id: 'second', name: 'Testing', prefix: 'def', revealable: true },
      ]),
    )
    .mockResolvedValueOnce(Response.json({ api_key: 'visible-key' }))
  vi.stubGlobal('fetch', request)
  try {
    render(
      <StudioAuthContext.Provider value={{ session, logout: vi.fn() }}>
        <StudioAccountMenu />
      </StudioAuthContext.Provider>,
    )
    fireEvent.click(screen.getByRole('button', { name: 'login.settings' }))
    await screen.findByLabelText('login.newPassword')
    expect(request).not.toHaveBeenCalled()
    fireEvent.click(screen.getByText('login.apiKey'))
    await screen.findByText('Testing')
    expect(screen.queryByText('visible-key')).toBeNull()
    fireEvent.click(screen.getAllByLabelText('login.reveal')[1])
    await screen.findByText('visible-key')
    expect(request.mock.calls[1][0]).toBe(
      '/api/v1/studio-auth/keys/second/reveal',
    )
    fireEvent.click(screen.getByLabelText('login.hide'))
    await vi.waitFor(() => expect(screen.queryByText('visible-key')).toBeNull())
  } finally {
    vi.unstubAllGlobals()
  }
})

it('keeps a new key available when the follow-up list request fails', async () => {
  const session = {
    account_id: 'team',
    user_id: 'alice',
    role: 'user' as const,
    csrf: 'csrf',
  }
  const request = vi
    .fn()
    .mockResolvedValueOnce(Response.json([]))
    .mockResolvedValueOnce(Response.json({ id: 'abc', api_key: 'new-secret' }))
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(
      Response.json([
        { id: 'abc', name: 'SDK', prefix: 'test', revealable: false },
      ]),
    )
  vi.stubGlobal('fetch', request)
  try {
    render(
      <StudioAuthContext.Provider value={{ session, logout: vi.fn() }}>
        <StudioAccountMenu />
      </StudioAuthContext.Provider>,
    )
    fireEvent.click(screen.getByRole('button', { name: 'login.settings' }))
    fireEvent.click(await screen.findByText('login.apiKey'))
    await screen.findByText('login.noKeys')
    fireEvent.click(screen.getByText('login.createKey'))
    const name = screen.getByLabelText('login.keyName')
    fireEvent.change(name, { target: { value: 'SDK' } })
    fireEvent.submit(name.closest('form')!)
    await screen.findByText('login.listFailed')
    expect(screen.getByText('new-secret')).toBeTruthy()
    fireEvent.click(screen.getByText('login.back'))
    await screen.findByText('SDK')
    expect(screen.getByText('new-secret')).toBeTruthy()
    expect(
      request.mock.calls.filter(([, options]) => options.method === 'POST'),
    ).toHaveLength(1)
  } finally {
    vi.unstubAllGlobals()
  }
})
