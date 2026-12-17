/**
 * Add provider — one three-step page.
 *
 * Absorbs ConnectChoiceDialog + ProviderConnectFlow + ImportCredentialsDialog
 * + ManualCallbackDialog + ManageProvidersDialog: four dialogs that chained
 * into each other, which is the wrong shape for a flow that branches and
 * that fails often enough to need its failure on screen.
 */
import { useCallback, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router-dom'
import { toast } from 'sonner'
import { RButton } from '@/components/rialto/primitives'
import { Screen } from '@/components/rialto/Screen'
import { usePhone } from '@/hooks/use-phone'
import { enableAllModels, setModelEffort, testModels, toggleModel } from './actions'
import { ConnectAuthStep } from './ConnectAuthStep'
import { ConnectCustomStep } from './ConnectCustomStep'
import { ConnectModelsStep } from './ConnectModelsStep'
import { ConnectStepBar } from './ConnectStepBar'
import { ConnectVendorRail } from './ConnectVendorRail'
import { addModelById, enableProvider } from './connect-actions'
import { isCustomEntry } from './custom-form'
import { accountLabel, disabledModelsOf, listedModelsOf } from './derive'
import { type ConnectFlow, type ConnectStep, useConnectFlow } from './useConnectFlow'
import { type ProvidersData, useProvidersData } from './useProvidersData'

const NEXT_STEP: Record<ConnectStep, ConnectStep> = { 1: 2, 2: 3, 3: 3 }
const PREV_STEP: Record<ConnectStep, ConnectStep> = { 1: 1, 2: 1, 3: 2 }

/**
 * Step 3's writes sit outside `useConnectFlow`'s guard, so they have no
 * inline failure card to land in — the card belongs to the auth step. A
 * toast is the only surface left, and it is needed: both actions here fail
 * by leaving the screen exactly as it was.
 */
const fail = (err: unknown): void => {
  toast.error(err instanceof Error ? err.message : String(err))
}

function ConnectPane({ flow, now, reload }: { flow: ConnectFlow; now: number; reload: () => Promise<void> }) {
  const { t } = useTranslation()
  const { entry, provider } = flow
  // Local to step 3: Enable all and Test all are each one write (or a
  // sequential run of them for Test all), and disabling the two buttons
  // for that stretch is enough to stop a double-click from overlapping two
  // runs. Nothing else on this step needs it — the per-row toggle and
  // effort writes are small enough to leave unguarded, same as before.
  const [bulkBusy, setBulkBusy] = useState(false)
  if (entry === undefined) {
    return <div className='min-w-0 px-6 py-6 text-xs text-muted-foreground'>{t('providers.connect.pickVendor')}</div>
  }
  if (flow.step === 3) {
    // A live account over any other: the pill and the confirmation line
    // are meant to say "this is who you just signed in as", and a `live`
    // probe is the strongest evidence of that this step has.
    const accounts = flow.subscription === undefined ? [] : flow.subscription.accounts
    const liveAccount = accounts.find((a) => a.authStatus === 'live')
    const account = liveAccount === undefined ? accounts[0] : liveAccount
    const connectedAccount = account === undefined ? null : accountLabel(account)
    return (
      <ConnectModelsStep
        entry={entry}
        provider={provider}
        connectedAccount={connectedAccount}
        busy={bulkBusy}
        custom={
          isCustomEntry(entry)
            ? {
                lookup: flow.lookup,
                onAddModel: async (id) => {
                  if (provider === undefined) return
                  try {
                    await addModelById(provider, id)
                    await reload()
                  } catch (err: unknown) {
                    fail(err)
                    // Rethrown so the form keeps what was typed.
                    throw err
                  }
                }
              }
            : undefined
        }
        onToggle={(model, next) => {
          if (provider === undefined) return
          toggleModel(provider, model, next).then(reload).catch(fail)
        }}
        onEffort={(model, next) => {
          if (provider === undefined) return
          setModelEffort(provider, model, next).then(reload).catch(fail)
        }}
        onEnableAll={() => {
          if (provider === undefined) return
          setBulkBusy(true)
          enableAllModels(provider)
            .then(reload)
            .catch(fail)
            .finally(() => setBulkBusy(false))
        }}
        onTestAll={() => {
          if (provider === undefined) return
          const disabled = new Set(disabledModelsOf(provider))
          const enabledModels = listedModelsOf(provider).filter((m) => !disabled.has(m))
          setBulkBusy(true)
          testModels(provider.name, enabledModels)
            .then(reload)
            .catch(fail)
            .finally(() => setBulkBusy(false))
        }}
      />
    )
  }
  // The Custom card has no credential to prove and no vendor to describe: its
  // step 2 is the form that makes the provider, so it replaces the auth step.
  if (isCustomEntry(entry)) {
    return (
      <ConnectCustomStep
        draft={flow.customDraft}
        existingNames={flow.existingNames}
        createdName={flow.createdName}
        ready={flow.customReady}
        busy={flow.busy}
        failure={flow.failure}
        now={now}
        onChange={flow.setCustomDraft}
        onConnect={flow.saveCustom}
      />
    )
  }
  return (
    <ConnectAuthStep
      entry={entry}
      oauthKind={flow.oauthKind}
      pending={flow.pending}
      device={flow.device}
      busy={flow.busy}
      failure={flow.failure}
      now={now}
      manualUrl={flow.manualUrl}
      projectId={flow.projectId}
      apiKeyDraft={flow.apiKeyDraft}
      onSignIn={flow.signIn}
      onStartDevice={flow.startDevice}
      onImport={flow.importFile}
      onManualUrlChange={flow.setManualUrl}
      onProjectIdChange={flow.setProjectId}
      onSubmitManual={flow.submitManual}
      onApiKeyChange={flow.setApiKeyDraft}
      onSaveApiKey={flow.saveApiKey}
    />
  )
}

/**
 * The rail and the step pane: side by side on a desktop, one at a time on
 * a phone. There the vendor list is step 1 and picking a vendor moves to
 * step 2 by itself, so a rail beside the pane would only ever be a way
 * back — which the header's Back already is.
 */
function ConnectBody({
  phone,
  flow,
  data,
  reload
}: {
  phone: boolean
  flow: ConnectFlow
  data: ProvidersData
  reload: () => Promise<void>
}) {
  const rail = (
    <ConnectVendorRail
      entries={flow.entries}
      selectedName={flow.entry === undefined ? null : flow.entry.name}
      onSelect={flow.selectVendor}
    />
  )
  if (phone) {
    return flow.step === 1 || flow.entry === undefined ? (
      rail
    ) : (
      <ConnectPane flow={flow} now={data.now} reload={reload} />
    )
  }
  return (
    <div className='grid h-full grid-cols-[22rem_1fr]'>
      {rail}
      <ConnectPane flow={flow} now={data.now} reload={reload} />
    </div>
  )
}

/**
 * Step 1 needs a vendor; step 3 needs the row the earlier steps created.
 * Custom's step 2 has to make that row itself, so Continue is the Connect
 * button's twin: ready once the form is valid, or once it has been sent.
 */
const canAdvance = (flow: ConnectFlow): boolean => {
  if (flow.step === 1) return flow.entry !== undefined
  if (flow.step === 2 && isCustomEntry(flow.entry)) return flow.createdName !== null || flow.customReady
  if (flow.step === 2 && flow.oauthKind === null) {
    return flow.provider !== undefined || flow.apiKeyDraft.trim() !== ''
  }
  if (flow.step === 3) return flow.provider !== undefined
  return true
}

export function AddProviderScreen() {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const { data, error, reload } = useProvidersData()
  const flow = useConnectFlow(data, reload)
  const { step, setStep, provider, entry } = flow
  const phone = usePhone()

  const cancel = useCallback(() => navigate('/providers'), [navigate])

  const back = useCallback(() => {
    if (step === 1) cancel()
    else setStep(PREV_STEP[step])
  }, [step, setStep, cancel])

  // Step 3's Continue is the only one that commits: the provider row has
  // existed since step 2 (the OAuth callback needs it) but stays switched
  // off until the operator has said which models it may serve.
  const advance = useCallback(async () => {
    // Custom's first Continue is the write itself: the provider does not
    // exist until it is sent. Back-then-Continue finds it created and just
    // moves on, rather than creating a second one.
    if (step === 2 && isCustomEntry(entry) && flow.createdName === null) {
      flow.saveCustom()
      return
    }
    if (step === 2 && !isCustomEntry(entry) && flow.oauthKind === null && flow.apiKeyDraft.trim() !== '') {
      flow.saveApiKey()
      return
    }
    if (step !== 3) {
      setStep(NEXT_STEP[step])
      return
    }
    if (provider === undefined) return
    try {
      await enableProvider(provider)
    } catch (err: unknown) {
      fail(err)
      return
    }
    navigate(`/providers/${encodeURIComponent(provider.name)}`)
  }, [step, setStep, provider, navigate, entry, flow])

  return (
    <Screen
      crumbs={[{ label: t('providers.connect.title') }]}
      actions={
        <>
          {phone || step > 1 ? (
            <RButton variant='ghost' icon='ri-arrow-left-line' onClick={back}>
              {t('common.back')}
            </RButton>
          ) : null}
          <RButton
            variant='primary'
            icon='ri-arrow-right-line'
            onClick={advance}
            disabled={!canAdvance(flow) || flow.busy}
          >
            {t(step === 3 ? 'providers.connect.finish' : 'common.continue')}
          </RButton>
        </>
      }
    >
      {phone ? (
        <p className='px-4 pt-3 text-xs text-muted-foreground'>{t('providers.connect.stepOf', { step })}</p>
      ) : (
        <ConnectStepBar current={step} onCancel={cancel} />
      )}
      {error !== null ? (
        <div className='px-6 py-6 text-xs text-destructive'>{error}</div>
      ) : data === null ? (
        <div className='px-6 py-6 text-xs text-muted-foreground'>{t('common.loading')}</div>
      ) : (
        <ConnectBody phone={phone} flow={flow} data={data} reload={reload} />
      )}
    </Screen>
  )
}
