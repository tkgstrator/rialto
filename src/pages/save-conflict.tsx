/** What the editors share for failures that have to stay on screen beside the draft. */
import { toast } from 'sonner'
import { ApiError, messageOf } from '@/app/api-client'
import { Button } from '@/components/ui/button'

export type SaveOutcome = { status: 'saved' } | { status: 'failed' } | { status: 'conflict'; message: string }

/**
 * Like `mutate`, except that a 409 to a versioned write is handed back rather
 * than toasted: the dialog has to keep saying so until the user has dealt with
 * it. A write without a version cannot be stale, so it is reported as usual.
 */
export const attemptSave = async (
  change: () => Promise<unknown>,
  done: string,
  versioned: boolean
): Promise<SaveOutcome> => {
  try {
    await change()
  } catch (error) {
    if (versioned && error instanceof ApiError && error.status === 409) {
      return { status: 'conflict', message: error.message }
    }
    toast.error(messageOf(error))
    return { status: 'failed' }
  }
  toast.success(done)
  return { status: 'saved' }
}

/** A one-click write has no draft to keep: a stale one is reported and the list is refreshed. */
export const writeSwitch = async (change: () => Promise<unknown>, done: string, reload: () => Promise<void>) => {
  const outcome = await attemptSave(change, done, true)
  if (outcome.status === 'failed') return
  if (outcome.status === 'conflict') toast.error(`Not changed: ${outcome.message} Showing the latest version.`)
  await reload()
}

interface InlineAlertProps {
  title: string
  detail: string
  action: string
  busy?: boolean
  onAction: () => void
}

export function InlineAlert({ title, detail, action, busy, onAction }: InlineAlertProps) {
  return (
    <div role='alert' className='flex flex-col items-start gap-2 rounded-lg border border-destructive/40 p-3 text-sm'>
      <p className='font-medium text-destructive'>{title}</p>
      <p className='break-words text-muted-foreground'>{detail}</p>
      <Button type='button' variant='outline' size='sm' disabled={busy} onClick={onAction}>
        {action}
      </Button>
    </div>
  )
}

export function ConflictAlert({
  message,
  reloading,
  onReload
}: {
  message: string
  reloading: boolean
  onReload: () => void
}) {
  return (
    <InlineAlert
      title='Not saved: conflict'
      detail={`${message} Your edits are still here. Reload latest replaces them with the saved version.`}
      action='Reload latest'
      busy={reloading}
      onAction={onReload}
    />
  )
}
