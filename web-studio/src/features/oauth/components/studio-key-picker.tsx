import { useContext, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  authPath,
  StudioAuthContext,
  studioRequest,
} from '#/features/connection/lib/studio-session'
import type { PersonalKey } from '#/features/connection/components/personal-keys'

export function useStudioKey() {
  const session = useContext(StudioAuthContext)?.session
  const [id, setId] = useState('')
  const [keys, setKeys] = useState<PersonalKey[]>()
  const [failed, setFailed] = useState(false)
  const { t } = useTranslation('studio')
  useEffect(() => {
    if (!session) return
    const controller = new AbortController()
    studioRequest<PersonalKey[]>(authPath + '/keys', {
      session,
      signal: controller.signal,
    })
      .then((rows) => {
        setKeys(rows)
        setId(rows.length === 1 ? rows[0].id : '')
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true)
      })
    return () => controller.abort()
  }, [session])
  const picker = session && (
    <label className="grid gap-2">
      {t('login.chooseKey')}
      {keys?.length ? (
        <select
          className="rounded-md border bg-background p-2"
          value={id}
          onChange={(e) => setId(e.target.value)}
        >
          <option value="" disabled>
            {t('login.chooseKey')}
          </option>
          {keys.map((k) => (
            <option key={k.id} value={k.id}>
              {k.name || t('login.defaultKey')} · {k.id.slice(-6)}
            </option>
          ))}
        </select>
      ) : (
        <span>
          {t(failed ? 'login.failed' : keys ? 'login.noKeys' : 'login.loading')}
        </span>
      )}
    </label>
  )
  return { session, id, picker }
}
