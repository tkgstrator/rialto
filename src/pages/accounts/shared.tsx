import { cn } from 'cn'
import { Pencil, Trash2 } from 'lucide-react'
import { type ReactNode, useId, useRef } from 'react'
import type { Account } from '@/app/api-client'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { isCliVendor, VENDORS } from '@/core/vendors'

export type Kind = Account['kind']

export const KIND_LABELS = { api_key: 'API key', cli_harness: 'CLI harness' } as const

// The vendor decides the kind, so the two cannot disagree.
export const vendorsOf = (kind: Kind) => VENDORS.filter((vendor) => isCliVendor(vendor) === (kind === 'cli_harness'))

export const isWholeNumber = (value: string): boolean => /^\d{1,5}$/.test(value) && Number(value) <= 10_000

export interface Choice {
  value: string
  label: string
}

interface ChoiceSelectProps {
  id?: string
  label?: string
  value: string
  choices: Choice[]
  onChange: (value: string) => void
}

export function ChoiceSelect({ id, label, value, choices, onChange }: ChoiceSelectProps) {
  return (
    <Select value={value} onValueChange={onChange}>
      <SelectTrigger id={id} aria-label={label} className='w-full min-w-0'>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {choices.map((choice) => (
          <SelectItem key={choice.value} value={choice.value}>
            {choice.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}

export function Toggle({
  label,
  checked,
  onChange
}: {
  label: string
  checked: boolean
  onChange: (on: boolean) => void
}) {
  const id = useId()
  return (
    <div className='flex items-center gap-2'>
      <Switch id={id} checked={checked} onCheckedChange={onChange} />
      <label htmlFor={id}>{label}</label>
    </div>
  )
}

export const destructiveOutlineClass =
  'shrink-0 border-destructive/40 text-destructive hover:bg-destructive/10 hover:text-destructive'

export function RowActions({
  name,
  onEdit,
  onDelete,
  wrap = false,
  disabled = false,
  children
}: {
  name: string
  onEdit: () => void
  onDelete: () => void
  wrap?: boolean
  disabled?: boolean
  children?: ReactNode
}) {
  return (
    <div className={cn('flex items-center gap-1.5', wrap ? 'flex-wrap' : 'flex-nowrap whitespace-nowrap')}>
      {children}
      <Button
        type='button'
        variant='outline'
        size='sm'
        className='shrink-0'
        aria-label={`Edit ${name}`}
        disabled={disabled}
        onClick={onEdit}
      >
        <Pencil />
        Edit
      </Button>
      <Button
        type='button'
        variant='outline'
        size='sm'
        className={destructiveOutlineClass}
        aria-label={`Delete ${name}`}
        disabled={disabled}
        onClick={onDelete}
      >
        <Trash2 />
        Delete
      </Button>
    </div>
  )
}

export function FormFooter({ submit, saving, onCancel }: { submit: string; saving: boolean; onCancel: () => void }) {
  return (
    <DialogFooter>
      <Button type='button' variant='outline' onClick={onCancel}>
        Cancel
      </Button>
      <Button type='submit' disabled={saving}>
        {submit}
      </Button>
    </DialogFooter>
  )
}

interface EditorDialogProps {
  title: string | undefined
  wide?: boolean
  onClose: () => void
  children: ReactNode
}

/** Open while there is a title; the form inside starts afresh each time. */
export function EditorDialog({ title, wide, onClose, children }: EditorDialogProps) {
  return (
    <Dialog open={title !== undefined} onOpenChange={(open) => (open ? undefined : onClose())}>
      {title === undefined ? null : (
        <DialogContent
          aria-describedby={undefined}
          className={cn('max-h-[90dvh] overflow-y-auto', wide === true && 'sm:max-w-2xl')}
        >
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
          </DialogHeader>
          {children}
        </DialogContent>
      )}
    </Dialog>
  )
}

/** After a conflict the list behind the dialog is stale, so closing has to refresh it just as saving does. */
export const useRefreshAfterConflict = (onDone: (refresh: boolean) => void) => {
  const stale = useRef(false)
  const markStale = () => {
    stale.current = true
  }
  const done = (saved: boolean) => {
    const refresh = saved || stale.current
    stale.current = false
    onDone(refresh)
  }
  return { done, markStale }
}

export const dialogTitle = (editing: { mode: 'create' | 'edit' } | undefined, what: string): string | undefined => {
  if (editing === undefined) return undefined
  return editing.mode === 'create' ? `Add ${what}` : `Edit ${what}`
}
