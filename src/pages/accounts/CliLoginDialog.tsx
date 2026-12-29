import { Copy, ExternalLink, Loader2 } from 'lucide-react'
import { type FormEvent, useCallback, useEffect, useId, useRef, useState } from 'react'
import { toast } from 'sonner'
import { type Account, api, type LoginInstructionsView, type LoginOutcomeView, messageOf } from '@/app/api-client'
import { FormField, mutate, VENDOR_LABELS } from '@/app/layout'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Textarea } from '@/components/ui/textarea'

const POLL_INTERVAL_MS = 2_500

const copyText = async (value: string): Promise<void> => {
  try {
    await navigator.clipboard.writeText(value)
    toast.success('Copied')
  } catch {
    toast.error('Copy failed. Select and copy manually.')
  }
}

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
  const [content, setContent] = useState('')
  const [saving, setSaving] = useState(false)

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (content.trim().length === 0) {
      toast.error(`Paste the contents of ${filename}.`)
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
          id={id}
          rows={6}
          className='font-mono text-xs'
          placeholder={`Paste ${filename}`}
          value={content}
          onChange={(event) => setContent(event.target.value)}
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
  const [token, setToken] = useState('')
  const [saving, setSaving] = useState(false)

  const submitToken = async (event: FormEvent) => {
    event.preventDefault()
    if (token.trim().length === 0) {
      toast.error('Paste the token from `claude setup-token`.')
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
              id={id}
              type='password'
              autoComplete='off'
              placeholder='sk-ant-oat…'
              value={token}
              onChange={(event) => setToken(event.target.value)}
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

const handleSettledOutcome = (
  outcome: LoginOutcomeView | null,
  setErrorText: (value: string | null) => void,
  onDone: (saved: boolean) => void
): void => {
  if (outcome === null) return
  if (outcome.status === 'signed-in') {
    toast.success('Signed in')
    onDone(true)
    return
  }
  if (outcome.status === 'failed') setErrorText(outcome.reason)
}

function HeadlessSignIn({ account, onDone }: { account: Account; onDone: (saved: boolean) => void }) {
  const codeId = useId()
  const [instructions, setInstructions] = useState<LoginInstructionsView | null>(null)
  const [active, setActive] = useState(false)
  const [starting, setStarting] = useState(false)
  const [submittingCode, setSubmittingCode] = useState(false)
  const [code, setCode] = useState('')
  const [errorText, setErrorText] = useState<string | null>(null)
  const pollController = useRef<AbortController | null>(null)

  const checkStatus = useCallback(async () => {
    pollController.current?.abort()
    const controller = new AbortController()
    pollController.current = controller
    try {
      const status = await api.accounts.getLoginStatus(account.id, controller.signal)
      if (controller.signal.aborted) return
      setActive(status.active)
      setInstructions(status.instructions)
      if (!status.active) handleSettledOutcome(status.outcome, setErrorText, onDone)
    } catch (error) {
      if (!controller.signal.aborted) setErrorText(messageOf(error))
    }
  }, [account.id, onDone])

  useEffect(() => {
    checkStatus()
    return () => pollController.current?.abort()
  }, [checkStatus])

  useEffect(() => {
    if (!active || instructions?.needsCode === true) return undefined
    const timer = setInterval(checkStatus, POLL_INTERVAL_MS)
    return () => clearInterval(timer)
  }, [active, instructions?.needsCode, checkStatus])

  const start = async () => {
    setStarting(true)
    setErrorText(null)
    try {
      const started = await api.accounts.startLogin(account.id)
      setInstructions(started.instructions)
      setActive(true)
    } catch (error) {
      setErrorText(messageOf(error))
    } finally {
      setStarting(false)
    }
  }

  const cancel = async () => {
    await mutate(() => api.accounts.cancelLogin(account.id), 'Sign-in cancelled')
    setActive(false)
    setInstructions(null)
    setCode('')
  }

  const submitCode = async (event: FormEvent) => {
    event.preventDefault()
    if (code.trim().length === 0) {
      toast.error('Paste the authorization code or callback URL.')
      return
    }
    setSubmittingCode(true)
    setErrorText(null)
    try {
      const result = await api.accounts.submitLoginCode(account.id, code.trim())
      if (result.outcome.status === 'signed-in') {
        toast.success('Signed in')
        onDone(true)
      } else if (result.outcome.status === 'failed') {
        setErrorText(result.outcome.reason)
        setActive(false)
      } else {
        setActive(false)
        setInstructions(null)
      }
    } catch (error) {
      setErrorText(messageOf(error))
    } finally {
      setSubmittingCode(false)
    }
  }

  return (
    <div className='flex flex-col gap-4'>
      {errorText === null ? null : (
        <p role='alert' className='text-sm text-destructive'>
          {errorText}
        </p>
      )}
      {instructions === null ? (
        <div className='flex items-center justify-between gap-3'>
          <Button type='button' onClick={start} disabled={starting}>
            {starting ? <Loader2 className='animate-spin' /> : null}
            {starting ? 'Starting sign-in…' : 'Start sign-in'}
          </Button>
          <Button type='button' variant='outline' onClick={() => onDone(false)}>
            Close
          </Button>
        </div>
      ) : (
        <>
          <div className='flex flex-col gap-2'>
            <span className='text-xs text-muted-foreground'>1. Open the sign-in link in your browser</span>
            <div className='flex items-center gap-2'>
              <Button asChild variant='outline' className='max-w-full'>
                <a href={instructions.url} target='_blank' rel='noopener noreferrer'>
                  <ExternalLink />
                  Open sign-in page
                </a>
              </Button>
              <Button type='button' variant='outline' size='sm' onClick={() => copyText(instructions.url)}>
                <Copy />
                Copy link
              </Button>
            </div>
          </div>
          {instructions.userCode === null ? null : (
            <div className='flex flex-col gap-1.5'>
              <span className='text-xs text-muted-foreground'>2. Enter this verification code</span>
              <div className='flex items-center gap-2'>
                <code className='rounded-md border bg-muted px-3 py-1.5 font-mono text-base font-semibold'>
                  {instructions.userCode}
                </code>
                <Button
                  type='button'
                  variant='outline'
                  size='sm'
                  onClick={() => {
                    if (instructions.userCode !== null) copyText(instructions.userCode)
                  }}
                >
                  <Copy />
                  Copy code
                </Button>
              </div>
            </div>
          )}
          {instructions.needsCode ? (
            <form onSubmit={submitCode} noValidate className='flex flex-col gap-3'>
              <FormField label='2. Paste the authorization code or callback URL' htmlFor={codeId}>
                <Input
                  id={codeId}
                  autoComplete='off'
                  placeholder='Authorization code or callback URL'
                  value={code}
                  onChange={(event) => setCode(event.target.value)}
                />
              </FormField>
              <DialogFooter>
                <Button type='button' variant='outline' onClick={cancel}>
                  Cancel sign-in
                </Button>
                <Button type='submit' disabled={submittingCode}>
                  {submittingCode ? 'Completing…' : 'Complete sign-in'}
                </Button>
              </DialogFooter>
            </form>
          ) : (
            <DialogFooter className='items-center sm:justify-between'>
              <span className='flex items-center gap-2 text-xs text-muted-foreground'>
                <Loader2 className='size-3.5 animate-spin' aria-hidden />
                Waiting for browser confirmation…
              </span>
              <Button type='button' variant='outline' onClick={cancel}>
                Cancel sign-in
              </Button>
            </DialogFooter>
          )}
        </>
      )}
    </div>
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
