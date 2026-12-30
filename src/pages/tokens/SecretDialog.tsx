import { Copy } from 'lucide-react'
import { toast } from 'sonner'
import { FormField } from '@/app/layout'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import type { IssuedToken } from './TokenFormDialog'

export const buildApiBaseUrl = (origin: string): string => `${origin.replace(/\/+$/, '')}/v1`

export const buildCurlSnippet = (baseUrl: string, secret: string): string =>
  `curl ${baseUrl}/models \\\n  -H "Authorization: Bearer ${secret}"`

const currentOrigin = (): string => (typeof window === 'undefined' ? '' : window.location.origin)

const copyText = async (value: string, label: string): Promise<void> => {
  try {
    // Undefined outside a secure context, which lands in the catch as well.
    await navigator.clipboard.writeText(value)
    toast.success(`${label} copied`)
  } catch {
    toast.error('Copying is blocked here. Select the text and copy it by hand.')
  }
}

export function SecretDialog({ issued, onClose }: { issued: IssuedToken | undefined; onClose: () => void }) {
  const baseUrl = buildApiBaseUrl(currentOrigin())
  const curlSnippet = issued === undefined ? '' : buildCurlSnippet(baseUrl, issued.secret)

  return (
    <Dialog open={issued !== undefined} onOpenChange={(open) => (open ? undefined : onClose())}>
      {issued === undefined ? null : (
        // A stray click must not throw away the only sight of the token.
        <DialogContent
          aria-describedby={undefined}
          className='max-h-[90dvh] overflow-y-auto sm:max-w-lg'
          onInteractOutside={(event) => event.preventDefault()}
        >
          <DialogHeader>
            <DialogTitle className='break-all'>Token for {issued.name}</DialogTitle>
          </DialogHeader>
          <p className='text-sm text-muted-foreground'>Copy this token now. It will not be shown again.</p>
          <div className='flex flex-col gap-4'>
            <FormField label='Access token'>
              <div className='flex gap-2'>
                <Input
                  readOnly
                  aria-label='Access token'
                  value={issued.secret}
                  className='font-mono text-xs'
                  onFocus={(event) => event.target.select()}
                />
                <Button type='button' className='shrink-0' onClick={() => void copyText(issued.secret, 'Token')}>
                  <Copy />
                  Copy
                </Button>
              </div>
            </FormField>
            <FormField label='API base URL'>
              <div className='flex gap-2'>
                <Input
                  readOnly
                  aria-label='API base URL'
                  value={baseUrl}
                  className='font-mono text-xs'
                  onFocus={(event) => event.target.select()}
                />
                <Button
                  type='button'
                  variant='outline'
                  className='shrink-0'
                  onClick={() => void copyText(baseUrl, 'Base URL')}
                >
                  <Copy />
                  Copy
                </Button>
              </div>
            </FormField>
            <FormField label='Quick test (curl)'>
              <div className='flex flex-col gap-2'>
                <pre className='overflow-x-auto rounded-md border bg-muted p-3 font-mono text-xs whitespace-pre-wrap break-all'>
                  <code>{curlSnippet}</code>
                </pre>
                <div className='flex justify-end'>
                  <Button
                    type='button'
                    variant='outline'
                    size='sm'
                    onClick={() => void copyText(curlSnippet, 'curl command')}
                  >
                    <Copy />
                    Copy curl
                  </Button>
                </div>
              </div>
            </FormField>
          </div>
          <DialogFooter>
            <Button type='button' variant='outline' onClick={onClose}>
              Done
            </Button>
          </DialogFooter>
        </DialogContent>
      )}
    </Dialog>
  )
}
