import { useState } from 'react'
import { type Account, api, type ModelRoute } from '@/app/api-client'
import { type Confirmation, cellClass, DataTable, mutate, VENDOR_LABELS } from '@/app/layout'
import { addPendingId, removePendingId } from '@/app/ui-helpers'
import { Badge } from '@/components/ui/badge'
import { Switch } from '@/components/ui/switch'
import { isCliVendor } from '@/core/vendors'
import { writeSwitch } from '../save-conflict'
import { RowActions } from './shared'

const MODEL_COLUMNS = [
  { label: 'Model' },
  { label: 'Modality' },
  { label: 'Tools' },
  { label: 'Targets, in order' },
  { label: 'Enabled' },
  { label: 'Actions' }
]

const EMPTY_SET: ReadonlySet<string> = new Set()

interface ModelsTableProps {
  models: ModelRoute[]
  accounts: Account[]
  reload: () => Promise<void>
  onEdit: (model: ModelRoute) => void
  onConfirm: (confirmation: Confirmation) => void
}

function TargetChain({ model, accounts }: { model: ModelRoute; accounts: Account[] }) {
  const pinned = (accountId: string | null): string => {
    if (accountId === null) return ''
    const account = accounts.find((candidate) => candidate.id === accountId)
    return ` (${account === undefined ? 'missing account' : account.name})`
  }
  return (
    <ol className='flex max-w-full flex-wrap gap-1 md:max-w-xl'>
      {model.targets.map((target, index) => (
        <li key={target.id} className='max-w-full'>
          <Badge
            className='h-auto max-w-full whitespace-normal break-words text-left'
            variant={target.enabled ? 'secondary' : 'outline'}
          >
            {index + 1}. {VENDOR_LABELS[target.vendor]} · {target.upstreamModel}
            {pinned(target.accountId)}
            {target.enabled ? '' : ' (off)'}
          </Badge>
        </li>
      ))}
    </ol>
  )
}

// CLI harnesses are text only, so the route flag counts only if an API-key target can serve it.
function ToolsSupport({ model }: { model: ModelRoute }) {
  if (!model.supportsTools) return <Badge variant='outline'>No tools</Badge>
  const served = model.targets.some((target) => target.enabled && !isCliVendor(target.vendor))
  if (!served) return <span className='text-xs text-muted-foreground'>Text only</span>
  return <Badge variant='outline'>Tools</Badge>
}

export const toggleModel = (model: ModelRoute, enabled: boolean, reload: () => Promise<void>) =>
  writeSwitch(
    () => api.models.update(model.id, { enabled, expectedVersion: model.version }),
    enabled ? 'Model enabled' : 'Model disabled',
    reload
  )

export function ModelsTable({ models, accounts, reload, onEdit, onConfirm }: ModelsTableProps) {
  const [togglingIds, setTogglingIds] = useState<ReadonlySet<string>>(EMPTY_SET)

  const change = async (work: () => Promise<unknown>, done: string): Promise<boolean> => {
    const ok = await mutate(work, done)
    if (ok) await reload()
    return ok
  }

  const toggleEnabled = async (model: ModelRoute, enabled: boolean) => {
    setTogglingIds((current) => addPendingId(current, model.id))
    try {
      await toggleModel(model, enabled, reload)
    } finally {
      setTogglingIds((current) => removePendingId(current, model.id))
    }
  }

  const confirmDelete = (model: ModelRoute) =>
    onConfirm({
      title: `Delete ${model.modelName}?`,
      body: 'Clients asking for this model are refused from now on. This cannot be undone.',
      action: 'Delete model',
      run: () => change(() => api.models.remove(model.id), 'Model deleted')
    })

  return (
    <>
      <div className='hidden md:block'>
        <DataTable label='Models' columns={MODEL_COLUMNS}>
          {models.map((model) => (
            <tr key={model.id}>
              <td className={`${cellClass} font-mono text-xs`}>{model.modelName}</td>
              <td className={cellClass}>{model.modality === 'chat' ? 'Chat' : 'Image'}</td>
              <td className={cellClass}>
                <ToolsSupport model={model} />
              </td>
              <td className={cellClass}>
                <TargetChain model={model} accounts={accounts} />
              </td>
              <td className={cellClass}>
                <Switch
                  aria-label={`${model.modelName} enabled`}
                  checked={model.enabled}
                  disabled={togglingIds.has(model.id)}
                  onCheckedChange={(enabled) => void toggleEnabled(model, enabled)}
                />
              </td>
              <td className={cellClass}>
                <RowActions name={model.modelName} onEdit={() => onEdit(model)} onDelete={() => confirmDelete(model)} />
              </td>
            </tr>
          ))}
        </DataTable>
      </div>
      <section aria-label='Models' className='md:hidden'>
        <ul className='divide-y rounded-lg border bg-card'>
          {models.map((model) => (
            <li key={model.id} className='flex flex-col gap-3 p-4'>
              <div className='flex items-start justify-between gap-3'>
                <div className='min-w-0'>
                  <div className='truncate font-mono text-xs font-medium'>{model.modelName}</div>
                  <div className='mt-1 flex flex-wrap items-center gap-1.5'>
                    <Badge variant='secondary'>{model.modality === 'chat' ? 'Chat' : 'Image'}</Badge>
                    <ToolsSupport model={model} />
                  </div>
                </div>
                <div className='flex shrink-0 items-center gap-2'>
                  <span className='text-xs text-muted-foreground'>Enabled</span>
                  <Switch
                    aria-label={`${model.modelName} enabled`}
                    checked={model.enabled}
                    disabled={togglingIds.has(model.id)}
                    onCheckedChange={(enabled) => void toggleEnabled(model, enabled)}
                  />
                </div>
              </div>
              <div className='flex flex-col gap-1'>
                <span className='text-xs text-muted-foreground'>Targets, in order</span>
                <TargetChain model={model} accounts={accounts} />
              </div>
              <RowActions
                name={model.modelName}
                wrap
                onEdit={() => onEdit(model)}
                onDelete={() => confirmDelete(model)}
              />
            </li>
          ))}
        </ul>
      </section>
    </>
  )
}
