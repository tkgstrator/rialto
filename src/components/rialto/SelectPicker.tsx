import type { ReactNode } from 'react'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'

const keyOf = (value: string) => `option:${value}`

export interface SelectPickerOption {
  value: string
  label: string
  icon?: ReactNode
}

export function SelectPicker({
  id,
  label,
  value,
  options,
  onChange,
  placeholder,
  disabled,
  className,
  reading
}: {
  id?: string
  label: string
  value: string
  options: readonly SelectPickerOption[]
  onChange: (value: string) => void
  placeholder?: string
  disabled?: boolean
  className?: string
  reading?: ReactNode
}) {
  return (
    <Select
      value={value === '' && placeholder !== undefined ? '' : keyOf(value)}
      onValueChange={(key) => onChange(key.slice('option:'.length))}
      disabled={disabled}
    >
      <SelectTrigger id={id} aria-label={label} className={className} size='sm'>
        <SelectValue placeholder={placeholder}>{reading}</SelectValue>
      </SelectTrigger>
      <SelectContent position='popper'>
        {options.map((option) => (
          <SelectItem key={option.value} value={keyOf(option.value)}>
            {option.icon}
            {option.icon === undefined ? option.label : <span className='min-w-0 truncate'>{option.label}</span>}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}
