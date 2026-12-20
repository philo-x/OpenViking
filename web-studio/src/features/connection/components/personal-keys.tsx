import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  Copy,
  Eye,
  EyeOff,
  Pencil,
  Plus,
  RefreshCw,
  Trash2,
} from 'lucide-react'
import { toast } from 'sonner'
import {
  authPath,
  updateChatKeys,
  selectChatKey,
  studioRequest,
  useStudioChatAccess,
} from '../lib/studio-session'
import type { PersonalKey, StudioSession } from '../lib/studio-session'
import { copyTextToClipboard } from '#/shared/lib/clipboard'
import { Button } from '#/shared/ui/button'
import { Input } from '#/shared/ui/input'

export type { PersonalKey } from '../lib/studio-session'

export function PersonalKeys({ session }: { session: StudioSession }) {
  const { t, i18n } = useTranslation('studio')
  const { keyId, keys: chatKeys } = useStudioChatAccess()
  const [keys, setKeys] = useState<PersonalKey[]>()
  const [editing, setEditing] = useState<string>()
  const [visible, setVisible] = useState<{ id: string; api_key: string }>()
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const path = authPath + '/keys'
  useEffect(() => {
    const controller = new AbortController()
    studioRequest<PersonalKey[]>(path, { session, signal: controller.signal })
      .then(setKeys)
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true)
      })
    return () => controller.abort()
  }, [path, session])

  async function run(fn: () => Promise<void>) {
    setBusy(true)
    setFailed(false)
    try {
      await fn()
    } catch {
      setFailed(true)
    } finally {
      setBusy(false)
    }
  }
  async function refreshKeys() {
    const updated = await studioRequest<PersonalKey[]>(path, { session })
    setKeys(updated)
    if (chatKeys) updateChatKeys(session, updated)
  }

  function mutate(
    action: 'create' | 'rename' | 'rotate' | 'revoke',
    id = '',
    name?: string,
  ) {
    if (
      (action === 'rotate' || action === 'revoke') &&
      !window.confirm(
        t('login.invalidate', {
          name: keys?.find((k) => k.id === id)?.name || t('login.defaultKey'),
        }),
      )
    )
      return
    void run(async () => {
      const url =
        path + (id ? '/' + id : '') + (action === 'rotate' ? '/rotate' : '')
      const result = await studioRequest<{
        id: string
        api_key: string | null
      }>(url, {
        session,
        method:
          action === 'rename'
            ? 'PATCH'
            : action === 'revoke'
              ? 'DELETE'
              : 'POST',
        body: action === 'revoke' ? undefined : { name },
      })
      setEditing(undefined)
      if (keyId === id && (action === 'rotate' || action === 'revoke')) {
        selectChatKey(
          session,
          result.api_key ? { id, api_key: result.api_key } : undefined,
        )
      }
      setVisible(
        result.api_key ? { id: result.id, api_key: result.api_key } : undefined,
      )
      // Never leave stale actions visible or lose a newly issued hash-only key
      // when the write succeeds but refreshing the list fails.
      setKeys(undefined)
      await refreshKeys()
    })
  }
  async function copyValue(value: string) {
    await copyTextToClipboard(value)
    toast.success(t('settings:toast.copied'))
  }
  function read(key: PersonalKey, action: 'show' | 'copy' | 'chat') {
    void run(async () => {
      if (action === 'show' && visible?.id === key.id) {
        setVisible(undefined)
        return
      }
      const value =
        visible?.id === key.id
          ? visible.api_key
          : (
              await studioRequest<{ api_key: string }>(
                path + '/' + key.id + '/reveal',
                { session, body: {} },
              )
            ).api_key
      if (action === 'chat') {
        selectChatKey(session, { id: key.id, api_key: value })
      } else if (action === 'copy') await copyValue(value)
      else setVisible({ id: key.id, api_key: value })
    })
  }
  function form(key?: PersonalKey) {
    return (
      <form
        className="flex flex-wrap items-center gap-2 py-2"
        onSubmit={(e) => {
          e.preventDefault()
          const name = String(new FormData(e.currentTarget).get('name')).trim()
          if (name) mutate(key ? 'rename' : 'create', key?.id, name)
        }}
      >
        <Input
          className="min-w-32 flex-1"
          name="name"
          aria-label={t('login.keyName')}
          placeholder={t('login.keyName')}
          defaultValue={key?.name || ''}
          required
          pattern=".*\S.*"
          maxLength={64}
          autoFocus
        />
        <Button
          type="button"
          variant="ghost"
          disabled={busy}
          onClick={() => setEditing(undefined)}
        >
          {t('login.cancel')}
        </Button>
        <Button disabled={busy} type="submit">
          {t('login.save')}
        </Button>
      </form>
    )
  }
  return (
    <div className="grid min-w-0 gap-3">
      <div className="flex items-center justify-between gap-2">
        <h3 className="font-semibold">{t('login.keys')}</h3>
        <Button
          size="sm"
          disabled={busy || !keys || editing !== undefined}
          onClick={() => {
            setVisible(undefined)
            setEditing('')
          }}
        >
          <Plus />
          {t('login.createKey')}
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">{t('login.keyInfo')}</p>
      {editing === '' && form()}
      {!keys && failed && visible && (
        <div className="grid min-w-0 gap-2 rounded bg-muted p-3">
          <code className="select-all break-all">{visible.api_key}</code>
          <Button
            className="justify-self-start"
            size="sm"
            variant="outline"
            onClick={() =>
              void copyValue(visible.api_key).catch(() =>
                toast.error(t('settings:toast.copyFailed')),
              )
            }
          >
            <Copy />
            {t('login.copy')}
          </Button>
        </div>
      )}
      {failed && (
        <div role="alert" className="text-destructive">
          {t(keys ? 'login.failed' : 'login.listFailed')}
          {!keys && (
            <Button variant="ghost" onClick={() => void run(refreshKeys)}>
              {t('login.back')}
            </Button>
          )}
        </div>
      )}
      {!keys && !failed && t('login.loading')}
      {keys?.length === 0 && editing === undefined && (
        <p className="py-10 text-center text-muted-foreground">
          {t('login.noKeys')}
        </p>
      )}
      {keys?.some(
        (key) => !key.revealable && key.id !== visible?.id && key.id !== keyId,
      ) && (
        <p className="text-xs text-muted-foreground">
          {t('login.chatHashOnly')}
        </p>
      )}
      <ul className="min-w-0 divide-y">
        {keys?.map((key) => {
          const shown = visible?.id === key.id
          const actions = [
            [
              shown ? EyeOff : Eye,
              t(shown ? 'login.hide' : 'login.reveal'),
              () => read(key, 'show'),
              !key.revealable && !shown,
            ],
            [
              Copy,
              t('login.copy'),
              () => read(key, 'copy'),
              !key.revealable && !shown,
            ],
            [Pencil, t('login.rename'), () => setEditing(key.id), false],
            [
              RefreshCw,
              t('login.rotateKey'),
              () => mutate('rotate', key.id),
              false,
            ],
            [
              Trash2,
              t('login.revokeKey'),
              () => mutate('revoke', key.id),
              false,
            ],
          ] as const
          return (
            <li key={key.id} className="py-3">
              {editing === key.id ? (
                form(key)
              ) : (
                <>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="min-w-0">
                      <h4 className="truncate font-medium">
                        {key.name || t('login.defaultKey')}
                      </h4>
                      <span className="text-xs text-muted-foreground">
                        {key.created_at &&
                          new Date(key.created_at).toLocaleDateString(
                            i18n.language,
                          )}
                      </span>
                    </div>
                    <div className="flex">
                      {actions.map(([Icon, label, click, disabled]) => (
                        <Button
                          key={label}
                          size="icon-sm"
                          variant="ghost"
                          title={label}
                          aria-label={label}
                          disabled={busy || disabled || editing !== undefined}
                          onClick={click}
                        >
                          <Icon />
                        </Button>
                      ))}
                    </div>
                  </div>
                  <code className="mt-1 block select-all rounded bg-muted px-2 py-1 text-xs break-all">
                    {shown ? visible.api_key : key.prefix + '••••••••'}
                  </code>
                  {(key.revealable || shown || keyId === key.id) && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="mt-2"
                      disabled={busy || editing !== undefined}
                      onClick={() =>
                        keyId === key.id
                          ? selectChatKey(session, undefined)
                          : read(key, 'chat')
                      }
                    >
                      {t(
                        keyId === key.id
                          ? 'login.stopChatKey'
                          : 'login.useChatKey',
                      )}
                    </Button>
                  )}
                  {!key.revealable && (
                    <p className="mt-1 text-xs text-muted-foreground">
                      {t(shown ? 'login.once' : 'login.hashOnly')}
                    </p>
                  )}
                </>
              )}
            </li>
          )
        })}
      </ul>
    </div>
  )
}
