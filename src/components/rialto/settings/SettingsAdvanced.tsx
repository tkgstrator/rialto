/**
 * Settings → Advanced. The raw config document and the health probe.
 *
 * Absorbs `JsonEditor` (the config document). A third tab, "Request
 * scratchpad", used to sit between them: it rendered a "not built yet"
 * panel whose copy sent the operator to `/debug` — a route that no
 * longer exists and whose own 404 says it "moved into Settings". A tab
 * that costs a click to reach a dead end is worse than no tab, so it is
 * gone until there is something to put in it.
 *
 * Tab state rides on the query string so each tab is linkable and the
 * shared `Tabs` primitive can stay a plain list of links. The pane opens
 * straight into the strip — hence `showHeading={false}`.
 */
import { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useSearchParams } from 'react-router-dom'
import { toast } from 'sonner'
import { useConfirm } from '@/components/rialto/ConfirmDialog'
import { RButton, Tabs } from '@/components/rialto/primitives'
import { ConfigDocument, maskSecrets, stripMasked } from '@/components/rialto/settings/advanced/ConfigDocument'
import { DangerZone } from '@/components/rialto/settings/advanced/DangerZone'
import { HealthPanel } from '@/components/rialto/settings/advanced/HealthPanel'
import { SettingsLayout } from '@/components/rialto/settings/SettingsLayout'
import { api, type HealthResponse } from '@/lib/api'
import { formatJson, isValidJson } from '@/lib/rialto/settings/envelope'

const TAB_KEYS = [
  { id: 'config', labelKey: 'settings.advanced.tabConfig', href: '?tab=config' },
  { id: 'health', labelKey: 'settings.advanced.tabHealth', href: '?tab=health' }
]

export function SettingsAdvanced() {
  const { t } = useTranslation()
  const [params] = useSearchParams()
  const requested = params.get('tab')
  // An old ?tab=scratch link now lands on the config document rather
  // than an empty pane — the tab it named is gone.
  const tab = requested === 'health' ? 'health' : 'config'
  const { confirm, dialog: confirmDialog } = useConfirm()

  const [health, setHealth] = useState<HealthResponse | null>(null)
  const [healthReachable, setHealthReachable] = useState(true)
  const loadHealth = useCallback(() => {
    api
      .getHealth()
      .then((res) => {
        setHealth(res)
        setHealthReachable(true)
      })
      .catch(() => setHealthReachable(false))
  }, [])
  // Re-probes on every visit to the tab, matching the old per-mount fetch
  // HealthPanel did on its own before this state moved up.
  useEffect(() => {
    if (tab === 'health') loadHealth()
  }, [tab, loadHealth])

  const [configText, setConfigText] = useState('')
  const [configBaseline, setConfigBaseline] = useState('')
  const [configSaving, setConfigSaving] = useState(false)
  // The unmasked document, kept so a save can put back the credentials
  // the operator never saw.
  const [configLoaded, setConfigLoaded] = useState<unknown>(null)

  const loadConfigDocument = useCallback(() => {
    api
      .get<unknown>('/config')
      .then((raw) => {
        const formatted = JSON.stringify(maskSecrets(raw), null, 2)
        setConfigLoaded(raw)
        setConfigText(formatted)
        setConfigBaseline(formatted)
      })
      .catch((e: Error) => toast.error(t('settings.advanced.readFailed', { message: e.message })))
  }, [t])

  useEffect(loadConfigDocument, [loadConfigDocument])

  const configValid = isValidJson(configText)
  const configDirty = configText !== configBaseline

  const formatConfigDocument = () => {
    const pretty = formatJson(configText)
    if (pretty === null) {
      toast.error(t('settings.advanced.cannotFormat'))
      return
    }
    setConfigText(pretty)
  }

  const saveConfigDocument = async () => {
    if (!configValid) {
      toast.error(t('settings.advanced.cannotSave'))
      return
    }
    const confirmed = await confirm({
      title: t('settings.advanced.saveConfirmTitle'),
      description: [
        { text: t('settings.advanced.saveConfirmBody') },
        { text: t('settings.advanced.saveConfirmWarning'), tone: 'destructive' }
      ],
      confirmLabel: t('settings.advanced.saveConfirmAction'),
      icon: 'ri-check-line'
    })
    if (!confirmed) return
    setConfigSaving(true)
    api
      .post<{ success: boolean; message: string }>('/config', stripMasked(JSON.parse(configText), configLoaded))
      .then((res) => {
        toast.success(res.message)
        loadConfigDocument()
      })
      .catch((e: Error) => toast.error(t('settings.common.saveFailed', { message: e.message })))
      .finally(() => setConfigSaving(false))
  }

  return (
    <SettingsLayout
      active='advanced'
      showHeading={false}
      actions={
        tab === 'health' ? undefined : (
          <RButton
            variant='primary'
            icon='ri-check-line'
            onClick={() => void saveConfigDocument()}
            disabled={!configValid || !configDirty || configSaving}
          >
            {t('common.save')}
          </RButton>
        )
      }
    >
      <div className='flex items-center gap-1 border-b border-border px-6 max-md:px-2'>
        <Tabs
          items={TAB_KEYS.map((item) => ({ id: item.id, label: t(item.labelKey), href: item.href }))}
          active={tab}
        />
      </div>

      {tab === 'health' ? (
        <HealthPanel health={health} reachable={healthReachable} onReload={loadHealth} />
      ) : (
        <>
          <ConfigDocument
            text={configText}
            onTextChange={setConfigText}
            valid={configValid}
            onLoad={loadConfigDocument}
            onFormat={formatConfigDocument}
          />
          <DangerZone />
        </>
      )}

      <div className='h-10' />
      {confirmDialog}
    </SettingsLayout>
  )
}
