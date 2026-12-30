import { Copy, ExternalLink, Loader2 } from 'lucide-react'
import { type FormEvent, type RefObject, useCallback, useEffect, useId, useRef, useState } from 'react'
import { toast } from 'sonner'
import { type Account, api, messageOf } from '@/app/api-client'
import { FormField, mutate } from '@/app/layout'
import { Button } from '@/components/ui/button'
import { DialogFooter } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import {
  applyLoginStarted,
  applyLoginStatus,
  type HeadlessLoginState,
  INITIAL_HEADLESS_LOGIN_STATE
} from './cli-login-state'

const POLL_INTERVAL_MS = 2_500

const copyText = async (value: string): Promise<void> => {
  try {
    await navigator.clipboard.writeText(value)
    toast.success('Copied')
  } catch {
    toast.error('Copy failed. Select and copy manually.')
  }
}

function IdleLoginView({
  retainedOutcome,
  starting,
  onStart,
  onClose
}: {
  retainedOutcome: HeadlessLoginState['retainedOutcome']
  starting: boolean
  onStart: () => void
  onClose: () => void
}) {
  return (
    <div className='flex flex-col gap-3'>
      {retainedOutcome?.status === 'signed-in' ? (
        <p className='text-sm text-muted-foreground'>Last sign-in succeeded.</p>
      ) : null}
      {retainedOutcome?.status === 'failed' ? (
        <p className='text-sm text-muted-foreground'>Last sign-in failed: {retainedOutcome.reason}</p>
      ) : null}
      <div className='flex items-center justify-between gap-3'>
        <Button type='button' onClick={onStart} disabled={starting}>
          {starting ? <Loader2 className='animate-spin' aria-hidden /> : null}
          {starting ? 'Starting sign-in…' : retainedOutcome === null ? 'Start sign-in' : 'Start new sign-in'}
        </Button>
        <Button type='button' variant='outline' onClick={onClose}>
          Close
        </Button>
      </div>
    </div>
  )
}

function ActiveLoginInstructions({
  instructions,
  code,
  codeId,
  codeInvalid,
  codeRef,
  submittingCode,
  onCodeChange,
  onSubmitCode,
  onCancel
}: {
  instructions: NonNullable<HeadlessLoginState['instructions']>
  code: string
  codeId: string
  codeInvalid: boolean
  codeRef: RefObject<HTMLInputElement>
  submittingCode: boolean
  onCodeChange: (value: string) => void
  onSubmitCode: (event: FormEvent) => void
  onCancel: () => void
}) {
  return (
    <>
      <div className='flex flex-col gap-2'>
        <span className='text-xs text-muted-foreground'>1. Open the sign-in link in your browser</span>
        <div className='flex flex-wrap items-center gap-2'>
          <Button asChild variant='outline' className='max-w-full'>
            <a href={instructions.url} target='_blank' rel='noopener noreferrer'>
              <ExternalLink />
              Open sign-in page
            </a>
          </Button>
          <Button type='button' variant='outline' size='sm' onClick={() => void copyText(instructions.url)}>
            <Copy />
            Copy link
          </Button>
        </div>
      </div>
      {instructions.userCode === null ? null : (
        <div className='flex flex-col gap-1.5'>
          <span className='text-xs text-muted-foreground'>2. Enter this verification code</span>
          <div className='flex flex-wrap items-center gap-2'>
            <code className='rounded-md border bg-muted px-3 py-1.5 font-mono text-base font-semibold'>
              {instructions.userCode}
            </code>
            <Button
              type='button'
              variant='outline'
              size='sm'
              onClick={() => {
                if (instructions.userCode !== null) void copyText(instructions.userCode)
              }}
            >
              <Copy />
              Copy code
            </Button>
          </div>
        </div>
      )}
      {instructions.needsCode ? (
        <form onSubmit={onSubmitCode} noValidate className='flex flex-col gap-3'>
          <FormField label='2. Paste the authorization code or callback URL' htmlFor={codeId}>
            <Input
              ref={codeRef}
              id={codeId}
              autoComplete='off'
              aria-invalid={codeInvalid}
              placeholder='Authorization code or callback URL'
              value={code}
              onChange={(event) => onCodeChange(event.target.value)}
            />
          </FormField>
          <DialogFooter>
            <Button type='button' variant='outline' onClick={onCancel}>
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
          <Button type='button' variant='outline' onClick={onCancel}>
            Cancel sign-in
          </Button>
        </DialogFooter>
      )}
    </>
  )
}

export function HeadlessSignIn({ account, onDone }: { account: Account; onDone: (saved: boolean) => void }) {
  const codeId = useId()
  const codeRef = useRef<HTMLInputElement>(null)
  const [login, setLogin] = useState<HeadlessLoginState>(INITIAL_HEADLESS_LOGIN_STATE)
  const [starting, setStarting] = useState(false)
  const [submittingCode, setSubmittingCode] = useState(false)
  const [code, setCode] = useState('')
  const [codeInvalid, setCodeInvalid] = useState(false)
  const loginRef = useRef<HeadlessLoginState>(INITIAL_HEADLESS_LOGIN_STATE)
  const mountedRef = useRef(true)
  const pollController = useRef<AbortController | null>(null)

  const commitLogin = useCallback((next: HeadlessLoginState) => {
    loginRef.current = next
    setLogin(next)
  }, [])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      pollController.current?.abort()
    }
  }, [])

  const checkStatus = useCallback(async () => {
    pollController.current?.abort()
    const controller = new AbortController()
    pollController.current = controller
    try {
      const status = await api.accounts.getLoginStatus(account.id, controller.signal)
      if (controller.signal.aborted || !mountedRef.current) return
      const transition = applyLoginStatus(loginRef.current, status)
      commitLogin(transition.next)
      if (transition.completedInSession) {
        toast.success('Signed in')
        onDone(true)
      }
    } catch (error) {
      if (!controller.signal.aborted && mountedRef.current) {
        commitLogin({ ...loginRef.current, errorText: messageOf(error) })
      }
    }
  }, [account.id, commitLogin, onDone])

  useEffect(() => {
    void checkStatus()
    return () => pollController.current?.abort()
  }, [checkStatus])

  useEffect(() => {
    if (!login.active || login.instructions?.needsCode === true) return undefined
    const timer = setInterval(() => {
      void checkStatus()
    }, POLL_INTERVAL_MS)
    return () => clearInterval(timer)
  }, [login.active, login.instructions?.needsCode, checkStatus])

  const start = async () => {
    pollController.current?.abort()
    setStarting(true)
    commitLogin({ ...loginRef.current, errorText: null })
    try {
      const started = await api.accounts.startLogin(account.id)
      if (!mountedRef.current) return
      commitLogin(applyLoginStarted(started.instructions))
    } catch (error) {
      if (mountedRef.current) commitLogin({ ...loginRef.current, errorText: messageOf(error) })
    } finally {
      if (mountedRef.current) setStarting(false)
    }
  }

  const cancel = async () => {
    pollController.current?.abort()
    await mutate(() => api.accounts.cancelLogin(account.id), 'Sign-in cancelled')
    if (!mountedRef.current) return
    commitLogin(INITIAL_HEADLESS_LOGIN_STATE)
    setCode('')
  }

  const submitCode = async (event: FormEvent) => {
    event.preventDefault()
    if (code.trim().length === 0) {
      setCodeInvalid(true)
      toast.error('Paste the authorization code or callback URL.')
      codeRef.current?.focus()
      return
    }
    setSubmittingCode(true)
    commitLogin({ ...loginRef.current, errorText: null })
    try {
      const result = await api.accounts.submitLoginCode(account.id, code.trim())
      if (!mountedRef.current) return
      if (result.outcome.status === 'signed-in') {
        toast.success('Signed in')
        onDone(true)
      } else if (result.outcome.status === 'failed') {
        commitLogin({ ...loginRef.current, active: false, startedInSession: false, errorText: result.outcome.reason })
      } else {
        commitLogin(INITIAL_HEADLESS_LOGIN_STATE)
      }
    } catch (error) {
      if (mountedRef.current) commitLogin({ ...loginRef.current, errorText: messageOf(error) })
    } finally {
      if (mountedRef.current) setSubmittingCode(false)
    }
  }

  return (
    <div className='flex flex-col gap-4'>
      {login.errorText === null ? null : (
        <p role='alert' className='text-sm text-destructive'>
          {login.errorText}
        </p>
      )}
      {login.instructions === null ? (
        <IdleLoginView
          retainedOutcome={login.retainedOutcome}
          starting={starting}
          onStart={() => void start()}
          onClose={() => onDone(false)}
        />
      ) : (
        <ActiveLoginInstructions
          instructions={login.instructions}
          code={code}
          codeId={codeId}
          codeInvalid={codeInvalid}
          codeRef={codeRef}
          submittingCode={submittingCode}
          onCodeChange={(value) => {
            setCode(value)
            if (codeInvalid) setCodeInvalid(false)
          }}
          onSubmitCode={(event) => void submitCode(event)}
          onCancel={() => void cancel()}
        />
      )}
    </div>
  )
}
