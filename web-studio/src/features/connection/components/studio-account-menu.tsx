import { useContext, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  SettingsIcon,
  KeyRoundIcon,
  LockKeyholeIcon,
  LogOutIcon,
} from 'lucide-react'
import {
  authPath,
  StudioAuthContext,
  studioRequest,
} from '#/features/connection/lib/studio-session'
import { Button } from '#/shared/ui/button'
import { PersonalKeys } from './personal-keys'
import { Dialog, DialogContent, DialogTitle } from '#/shared/ui/dialog'
import { Tabs, TabsList, TabsTrigger, TabsContent } from '#/shared/ui/tabs'
import { Input } from '#/shared/ui/input'

export function NewPasswordField({
  initial = false,
}: { initial?: boolean } = {}) {
  const { t } = useTranslation('studio')
  return (
    <label className="grid gap-2 text-sm">
      {t(initial ? 'login.initialPassword' : 'login.newPassword')}
      <Input
        type="password"
        name="password"
        minLength={6}
        maxLength={256}
        required
        autoComplete="new-password"
      />
    </label>
  )
}

export function StudioAccountMenu() {
  const auth = useContext(StudioAuthContext)
  const { t } = useTranslation('studio')
  const [open, setOpen] = useState(false)
  const session = auth?.session
  if (!session) return null
  return (
    <>
      <Button
        variant="ghost"
        className="min-w-0 flex-1 justify-start group-data-[collapsible=icon]:size-8 group-data-[collapsible=icon]:flex-none group-data-[collapsible=icon]:justify-center"
        aria-label={t('login.settings')}
        title={t('login.settings')}
        onClick={() => setOpen(true)}
      >
        <SettingsIcon />
        <span className="group-data-[collapsible=icon]:hidden">
          {t('login.settings')}
        </span>
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="gap-4 sm:max-w-3xl">
          <DialogTitle>{t('login.settings')}</DialogTitle>
          <Tabs
            orientation="vertical"
            defaultValue="account"
            className="min-h-80 min-w-0 gap-5 max-sm:flex-col"
          >
            <TabsList className="shrink-0 gap-1 bg-transparent p-0 max-sm:group-data-vertical/tabs:flex-row">
              <TabsTrigger value="account">
                <LockKeyholeIcon />
                {t('login.personal')}
              </TabsTrigger>
              <TabsTrigger value="keys">
                <KeyRoundIcon />
                {t('login.apiKey')}
              </TabsTrigger>
            </TabsList>
            <TabsContent
              value="account"
              className="min-w-0 flex-1 sm:border-l sm:pl-6"
            >
              <PasswordForm />
            </TabsContent>
            <TabsContent
              value="keys"
              className="min-w-0 flex-1 sm:border-l sm:pl-6"
            >
              <PersonalKeys session={session} />
            </TabsContent>
          </Tabs>
        </DialogContent>
      </Dialog>
    </>
  )
}

function PasswordForm() {
  const auth = useContext(StudioAuthContext)
  const { t } = useTranslation('studio')
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const session = auth?.session
  if (!session) return null
  return (
    <form
      className="grid max-w-md gap-4"
      onSubmit={async (event) => {
        event.preventDefault()
        const data = new FormData(event.currentTarget)
        if (data.get('password') !== data.get('confirm')) {
          setError(t('login.mismatch'))
          return
        }
        setPending(true)
        try {
          await studioRequest(authPath + '/password', {
            session,
            body: {
              old_password: data.get('old'),
              password: data.get('password'),
            },
          })
          auth.logout()
        } catch {
          setError(t('login.failed'))
          setPending(false)
        }
      }}
    >
      <div className="grid gap-1">
        <strong className="break-all">{session.user_id}</strong>
        <span className="text-xs text-muted-foreground">
          {t('login.account')} · {session.account_id} ·{' '}
          {session.role.toUpperCase()}
        </span>
      </div>
      <label className="grid gap-2">
        {t('login.current')}
        <Input
          type="password"
          name="old"
          required
          autoComplete="current-password"
        />
      </label>
      <NewPasswordField />
      <label className="grid gap-2">
        {t('login.confirm')}
        <Input
          type="password"
          name="confirm"
          required
          autoComplete="new-password"
        />
      </label>
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
      <Button type="submit" className="justify-self-start" disabled={pending}>
        {t('login.change')}
      </Button>
    </form>
  )
}

export function StudioSignOut({ itemClass }: { itemClass: string }) {
  const { t } = useTranslation('studio')
  const auth = useContext(StudioAuthContext)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState(false)
  if (!auth?.session) return null
  return (
    <div className="border-t border-border/60 pt-1">
      <button
        type="button"
        className={itemClass}
        disabled={pending}
        onClick={async () => {
          setPending(true)
          try {
            await studioRequest(authPath + '/logout', {
              session: auth.session,
              body: {},
            })
            auth.logout()
          } catch {
            setError(true)
            setPending(false)
          }
        }}
      >
        <LogOutIcon className="size-4 text-muted-foreground" />
        {t('login.signOut')}
      </button>
      {error && <p role="alert">{t('login.failed')}</p>}
    </div>
  )
}
