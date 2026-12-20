import { useEffect, useState, useRef, useLayoutEffect } from 'react'
import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { fetchServerHealth } from '#/features/connection/lib/health'
import {
  authPath,
  StudioAuthContext,
  bindStudioSession,
  studioRequest,
  StudioError,
} from '#/features/connection/lib/studio-session'
import type { StudioSession } from '#/features/connection/lib/studio-session'
import { Button } from '#/shared/ui/button'
import { Input } from '#/shared/ui/input'
import { Card, CardContent, CardHeader, CardTitle } from '#/shared/ui/card'

function useRequest() {
  const { t } = useTranslation('studio')
  const [error, setError] = useState('')
  const [pending, setPending] = useState(false)
  async function run(fn: () => Promise<void>) {
    setPending(true)
    setError('')
    try {
      await fn()
    } catch (e) {
      const status = e instanceof StudioError ? e.status : 0
      setError(
        status === 401
          ? t('login.invalid')
          : status === 403
            ? t('login.denied')
            : status === 429
              ? t('login.limited')
              : t('login.failed'),
      )
    } finally {
      setPending(false)
    }
  }
  return { error, pending, run }
}

export function StudioLoginBoundary({ children }: { children: ReactNode }) {
  const { t } = useTranslation('studio')
  const [serverHealth, setHealth] = useState<Record<string, unknown>>()
  const [mode, setMode] = useState<'loading' | 'key' | 'login' | 'error'>(
    'loading',
  )
  const [account, setAccount] = useState('')
  const [user, setUser] = useState('')
  const [fixed, setFixed] = useState('')
  const [session, setSession] = useState<StudioSession>()
  const [expired, setExpired] = useState(false)
  const { run, error, pending } = useRequest()

  useEffect(() => {
    const controller = new AbortController()
    const cancelled = () => controller.signal.aborted
    async function discover() {
      if (window.location.protocol !== 'https:') {
        setMode('key')
        return
      }
      let enabled = false
      try {
        const health = await fetchServerHealth(
          window.location.origin,
          {},
          controller.signal,
        )
        if (cancelled()) return
        if (!health.studio_login || health.service === 'openviking-gateway') {
          setMode('key')
          return
        }
        enabled = true
        setHealth(health)
        const tenant =
          (health.studio_login as { default_account?: string })
            .default_account || ''
        setFixed(tenant)
        if (tenant) setAccount(tenant)
        const restored = await studioRequest<StudioSession>(authPath + '/me', {
          signal: controller.signal,
        })
        if (!cancelled()) setSession(restored)
        if (!cancelled()) setMode('login')
      } catch (e) {
        if (!cancelled())
          setMode(
            enabled && e instanceof StudioError && e.status === 401
              ? 'login'
              : enabled
                ? 'error'
                : 'key',
          )
      }
    }
    void discover()
    return () => {
      controller.abort()
    }
  }, [])

  const channel = useRef<BroadcastChannel | null>(null)
  useEffect(() => {
    if (mode !== 'login' || !('BroadcastChannel' in window)) return
    const listener = new BroadcastChannel('ov-studio-session')
    channel.current = listener
    listener.onmessage = () => window.location.reload()
    return () => {
      channel.current = null
      listener.close()
    }
  }, [mode])
  function update(next?: StudioSession) {
    setSession(next)
    setExpired(false)
    channel.current?.postMessage('changed')
  }
  useLayoutEffect(() => {
    if (!session) return
    return bindStudioSession(session, () => {
      setSession(undefined)
      setExpired(true)
    })
  }, [session])
  if (mode === 'key' || session) {
    if (!serverHealth) return children
    return (
      <StudioAuthContext.Provider
        value={{
          session,
          health: serverHealth,
          logout: () => {
            update()
            setMode('login')
          },
        }}
      >
        {children}
      </StudioAuthContext.Provider>
    )
  }
  if (mode === 'loading') return <div role="status">{t('login.loading')}</div>
  if (mode === 'error')
    return (
      <main className="mx-auto grid max-w-md gap-4 p-8">
        <p role="alert">{t('login.unavailable')}</p>
        <Button onClick={() => window.location.reload()}>
          {t('login.back')}
        </Button>
      </main>
    )
  return (
    <main className="flex min-h-svh items-center justify-center bg-muted/40 p-5">
      <div className="grid w-full max-w-md gap-4">
        <Card>
          <CardHeader>
            <CardTitle>{t('login.title')}</CardTitle>
          </CardHeader>
          <CardContent>
            <form
              className="grid gap-4"
              onSubmit={(e) => {
                e.preventDefault()
                const password = new FormData(e.currentTarget).get('password')
                void run(async () => {
                  update(
                    await studioRequest<StudioSession>(authPath + '/login', {
                      body: {
                        account_id: account.trim(),
                        user_id: user.trim(),
                        password,
                      },
                    }),
                  )
                })
              }}
            >
              {!fixed && (
                <label>
                  {t('login.account')}
                  <Input
                    value={account}
                    onChange={(e) => setAccount(e.target.value)}
                    required
                  />
                </label>
              )}

              <label>
                {t('login.user')}
                <Input
                  autoComplete="username"
                  value={user}
                  onChange={(e) => setUser(e.target.value)}
                  required
                />
              </label>
              <label>
                {t('login.password')}
                <Input
                  type="password"
                  name="password"
                  maxLength={256}
                  autoComplete="current-password"
                  required
                />
              </label>
              {expired && <p role="status">{t('login.expired')}</p>}
              {error && (
                <p className="text-destructive" role="alert">
                  {error}
                </p>
              )}
              <Button disabled={pending} type="submit">
                {t('login.signIn')}
              </Button>
              <Button
                type="button"
                variant="ghost"
                onClick={() => setMode('key')}
              >
                {t('login.useKey')}
              </Button>
            </form>
          </CardContent>
        </Card>
      </div>
    </main>
  )
}
