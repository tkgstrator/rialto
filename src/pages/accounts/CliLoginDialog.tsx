import { type FormEvent, useId, useRef, useState } from 'react'
import { toast } from 'sonner'
import { type Account, api } from '@/app/api-client'
import { FormField, mutate, VENDOR_LABELS } from '@/app/layout'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Textarea } from '@/components/ui/textarea'
import { HeadlessSignIn } from './HeadlessSignIn'

function CredentialFileForm({
  account,
  filename,
  onDone
}: {
  account: Account
  filename: string
  onDone: (saved: boolean) => void
}) {
  const id = useId()
  const fieldRef = useRef<HTMLTextAreaElement>(null)
  const [content, setContent] = useState('')
  const [invalid, setInvalid] = useState(false)
  const [saving, setSaving] = useState(false)

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (content.trim().length === 0) {
      setInvalid(true)
      toast.error(`Paste the contents of ${filename}.`)
      fieldRef.current?.focus()
      return
    }
    setSaving(true)
    const saved = await mutate(
      () => api.accounts.saveCredentials(account.id, { filename, content: content.trim() }),
      'Credentials saved. Run Probe to verify.'
    )
    setSaving(false)
    if (saved) onDone(true)
  }

  return (
    <form onSubmit={submit} noValidate className='flex flex-col gap-4'>
      <FormField label={`${filename} JSON`} htmlFor={id}>
        <Textarea
          ref={fieldRef}
          id={id}
          rows={6}
          aria-invalid={invalid}
          className='font-mono text-xs'
          placeholder={`Paste ${filename}`}
          value={content}
          onChange={(event) => {
            setContent(event.target.value)
            if (invalid) setInvalid(false)
          }}
        />
      </FormField>
      <DialogFooter>
        <Button type='button' variant='outline' onClick={() => onDone(false)}>
          Cancel
        </Button>
        <Button type='submit' disabled={saving}>
          {saving ? 'Saving…' : 'Save credentials'}
        </Button>
      </DialogFooter>
    </form>
  )
}

function ClaudeSignIn({ account, onDone }: { account: Account; onDone: (saved: boolean) => void }) {
  const id = useId()
  const tokenRef = useRef<HTMLInputElement>(null)
  const [token, setToken] = useState('')
  const [invalid, setInvalid] = useState(false)
  const [saving, setSaving] = useState(false)

  const submitToken = async (event: FormEvent) => {
    event.preventDefault()
    if (token.trim().length === 0) {
      setInvalid(true)
      toast.error('Paste the token from `claude setup-token`.')
      tokenRef.current?.focus()
      return
    }
    setSaving(true)
    const saved = await mutate(
      () => api.accounts.saveCredentials(account.id, { token: token.trim() }),
      'Claude setup token saved. Run Probe to verify.'
    )
    setSaving(false)
    if (saved) onDone(true)
  }

  return (
    <Tabs defaultValue='token' className='gap-4'>
      <TabsList>
        <TabsTrigger value='token'>Setup token</TabsTrigger>
        <TabsTrigger value='file'>.credentials.json</TabsTrigger>
      </TabsList>
      <TabsContent value='token'>
        <form onSubmit={submitToken} noValidate className='flex flex-col gap-4'>
          <FormField label='Claude setup token (`claude setup-token`)' htmlFor={id}>
            <Input
              ref={tokenRef}
              id={id}
              type='password'
              autoComplete='off'
              aria-invalid={invalid}
              placeholder='sk-ant-oat…'
              value={token}
              onChange={(event) => {
                setToken(event.target.value)
                if (invalid) setInvalid(false)
              }}
            />
          </FormField>
          <DialogFooter>
            <Button type='button' variant='outline' onClick={() => onDone(false)}>
              Cancel
            </Button>
            <Button type='submit' disabled={saving}>
              {saving ? 'Saving…' : 'Save token'}
            </Button>
          </DialogFooter>
        </form>
      </TabsContent>
      <TabsContent value='file'>
        <CredentialFileForm account={account} filename='.credentials.json' onDone={onDone} />
      </TabsContent>
    </Tabs>
  )
}

function CodexSignIn({ account, onDone }: { account: Account; onDone: (saved: boolean) => void }) {
  return (
    <Tabs defaultValue='device' className='gap-4'>
      <TabsList>
        <TabsTrigger value='device'>Device sign-in</TabsTrigger>
        <TabsTrigger value='file'>auth.json</TabsTrigger>
      </TabsList>
      <TabsContent value='device'>
        <HeadlessSignIn account={account} onDone={onDone} />
      </TabsContent>
      <TabsContent value='file'>
        <CredentialFileForm account={account} filename='auth.json' onDone={onDone} />
      </TabsContent>
    </Tabs>
  )
}

export function CliLoginDialog({
  account,
  onDone
}: {
  account: Account | undefined
  onDone: (saved: boolean) => void
}) {
  return (
    <Dialog open={account !== undefined} onOpenChange={(open) => (open ? undefined : onDone(false))}>
      {account === undefined ? null : (
        <DialogContent aria-describedby={undefined} className='max-h-[90dvh] overflow-y-auto'>
          <DialogHeader>
            <DialogTitle>
              Sign in · {account.name} ({VENDOR_LABELS[account.vendor]})
            </DialogTitle>
          </DialogHeader>
          {account.vendor === 'claude_cli' ? <ClaudeSignIn account={account} onDone={onDone} /> : null}
          {account.vendor === 'codex_cli' ? <CodexSignIn account={account} onDone={onDone} /> : null}
          {account.vendor === 'agy_cli' ? <HeadlessSignIn account={account} onDone={onDone} /> : null}
        </DialogContent>
      )}
    </Dialog>
  )
}
