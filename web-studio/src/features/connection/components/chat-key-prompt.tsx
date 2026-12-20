import { toast } from 'sonner'
import { KeyRoundIcon } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { StudioSession } from '../lib/studio-session'
import {
  authPath,
  copyChatKey,
  loadChatKeys,
  selectChatKey,
  studioRequest,
  useStudioChatAccess,
  updateChatKeys,
} from '../lib/studio-session'
import { Button } from '#/shared/ui/button'
import { copyTextToClipboard } from '#/shared/lib/clipboard'

export function ChatKeyPrompt({
  session,
  disabled,
}: {
  session: StudioSession
  disabled: boolean
}) {
  const { t } = useTranslation('studio')
  const { keyId, keys } = useStudioChatAccess()
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const [retry, setRetry] = useState(0)
  const missing = !keys
  useEffect(() => {
    if (!missing && !retry) return
    const controller = new AbortController()
    setFailed(false)
    void loadChatKeys(session, controller.signal).catch(() => {
      if (!controller.signal.aborted) setFailed(true)
    })
    return () => controller.abort()
  }, [session, missing, retry])

  async function choose(id?: string) {
    setBusy(true)
    setFailed(false)
    try {
      const path = authPath + '/keys'
      if (id) {
        const { api_key } = await studioRequest<{ api_key: string }>(
          path + '/' + id + '/reveal',
          { session, body: {} },
        )
        selectChatKey(session, { id, api_key })
      } else {
        const key = await studioRequest<{ id: string; api_key: string }>(path, {
          session,
          body: { name: 'Studio Agent' },
        })
        selectChatKey(session, key)
        updateChatKeys(session, [
          ...(keys ?? []),
          {
            id: key.id,
            name: 'Studio Agent',
            prefix: key.api_key.slice(0, 8),
            created_at: null,
            revealable: false,
          },
        ])
        await loadChatKeys(session)
      }
    } catch {
      setFailed(true)
    } finally {
      setBusy(false)
    }
  }
  const hashOnly = keys?.find((k) => k.id === keyId && !k.revealable)
  return (
    <div className="relative z-10 mx-auto flex w-full max-w-4xl flex-wrap items-center gap-2 px-4 py-2 text-xs text-muted-foreground">
      <KeyRoundIcon className="size-3.5" />
      {!keys && !failed && t('login.loading')}
      {keys?.length === 0 && t('login.chatKeyRequired')}
      {!!keys?.length && (
        <label className="flex min-w-0 items-center gap-2">
          <span className="shrink-0">{t('login.apiKey')}</span>
          <select
            className="min-w-0 max-w-52 truncate rounded border bg-background px-2 py-1 text-foreground"
            disabled={disabled || busy}
            value={keyId ?? ''}
            onChange={(e) => void choose(e.target.value)}
          >
            <option disabled value="">
              {t('login.configureChatKey')}
            </option>
            {keys.map((k) => (
              <option key={k.id} value={k.id} disabled={!k.revealable}>
                {k.name || t('login.defaultKey')} · {k.prefix}…
              </option>
            ))}
          </select>
        </label>
      )}
      {keys && !keyId && !keys.some((k) => k.revealable) && (
        <>
          {keys.length > 0 && t('login.chatHashOnly')}
          <Button
            type="button"
            size="sm"
            disabled={busy || disabled}
            onClick={() => void choose()}
          >
            {t('login.createChatKey')}
          </Button>
        </>
      )}
      {hashOnly && <span>{t('login.chatKeyOnce')}</span>}
      {hashOnly && (
        <Button
          size="sm"
          variant="outline"
          onClick={() =>
            void copyChatKey(session, copyTextToClipboard).then(
              () => toast.success(t('settings:toast.copied')),
              () => toast.error(t('settings:toast.copyFailed')),
            )
          }
        >
          {t('login.copy')}
        </Button>
      )}
      {failed && (
        <span role="alert">
          {t('login.failed')}{' '}
          <Button variant="ghost" onClick={() => setRetry((v) => v + 1)}>
            {t('login.back')}
          </Button>
        </span>
      )}
    </div>
  )
}
