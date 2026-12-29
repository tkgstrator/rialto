import { type Account, api, type ModelRoute } from '@/app/api-client'
import { type Confirmation, cellClass, DataTable, mutate, VENDOR_LABELS } from '@/app/layout'
import { Badge } from '@/components/ui/badge'
import { Switch } from '@/components/ui/switch'
import { RowActions } from './shared'

const MODEL_COLUMNS = [
  { label: 'Model' },
  { label: 'Modality' },
  { label: 'Tools' },
  { label: 'Targets, in order' },
  { label: 'Enabled' },
  { label: 'Actions' }
]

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
    <ol className='flex max-w-xl flex-wrap gap-1'>
      {model.targets.map((target, index) => (
        <li key={target.id}>
          <Badge variant={target.enabled ? 'secondary' : 'outline'}>
            {index + 1}. {VENDOR_LABELS[target.vendor]} · {target.upstreamModel}
            {pinned(target.accountId)}
            {target.enabled ? '' : ' (off)'}
          </Badge>
        </li>
      ))}
    </ol>
  )
}

export function ModelsTable({ models, accounts, reload, onEdit, onConfirm }: ModelsTableProps) {
  const change = async (work: () => Promise<unknown>, done: string) => {
    await mutate(work, done)
    await reload()
  }
  return (
    <DataTable label='Models' columns={MODEL_COLUMNS}>
      {models.map((model) => (
        <tr key={model.id}>
          <td className={`${cellClass} font-mono text-xs`}>{model.modelName}</td>
          <td className={cellClass}>{model.modality === 'chat' ? 'Chat' : 'Image'}</td>
          <td className={cellClass}>
            <Badge variant='outline'>{model.supportsTools ? 'Tools' : 'No tools'}</Badge>
          </td>
          <td className={cellClass}>
            <TargetChain model={model} accounts={accounts} />
          </td>
          <td className={cellClass}>
            <Switch
              aria-label={`${model.modelName} enabled`}
              checked={model.enabled}
              onCheckedChange={(enabled) =>
                change(() => api.models.update(model.id, { enabled }), enabled ? 'Model enabled' : 'Model disabled')
              }
            />
          </td>
          <td className={cellClass}>
            <RowActions
              name={model.modelName}
              onEdit={() => onEdit(model)}
              onDelete={() =>
                onConfirm({
                  title: `Delete ${model.modelName}?`,
                  body: 'Clients asking for this model are refused from now on. This cannot be undone.',
                  action: 'Delete model',
                  run: () => change(() => api.models.remove(model.id), 'Model deleted')
                })
              }
            />
          </td>
        </tr>
      ))}
    </DataTable>
  )
}
