/**
 * Pure state transitions for HeadlessSignIn so pre-existing terminal outcomes
 * from earlier logins never auto-close a newly opened dialog.
 */
import type { LoginInstructionsView, LoginOutcomeView, LoginStatusView } from '@/app/api-client'

export interface HeadlessLoginState {
  active: boolean
  startedInSession: boolean
  instructions: LoginInstructionsView | null
  retainedOutcome: LoginOutcomeView | null
  errorText: string | null
}

export const INITIAL_HEADLESS_LOGIN_STATE: HeadlessLoginState = {
  active: false,
  startedInSession: false,
  instructions: null,
  retainedOutcome: null,
  errorText: null
}

export interface LoginStatusTransition {
  next: HeadlessLoginState
  completedInSession: boolean
}

export const applyLoginStatus = (
  previous: HeadlessLoginState,
  status: Pick<LoginStatusView, 'active' | 'instructions' | 'outcome'>
): LoginStatusTransition => {
  if (status.active) {
    return {
      completedInSession: false,
      next: {
        active: true,
        startedInSession: true,
        instructions: status.instructions,
        retainedOutcome: null,
        errorText: null
      }
    }
  }

  if (!previous.startedInSession) {
    // Do not auto-close or toast for a terminal outcome left over from an earlier login.
    return {
      completedInSession: false,
      next: {
        active: false,
        startedInSession: false,
        instructions: null,
        retainedOutcome: status.outcome,
        errorText: null
      }
    }
  }

  if (status.outcome?.status === 'signed-in') {
    return {
      completedInSession: true,
      next: {
        active: false,
        startedInSession: false,
        instructions: null,
        retainedOutcome: null,
        errorText: null
      }
    }
  }

  if (status.outcome?.status === 'failed') {
    return {
      completedInSession: false,
      next: {
        active: false,
        startedInSession: false,
        instructions: null,
        retainedOutcome: null,
        errorText: status.outcome.reason
      }
    }
  }

  return {
    completedInSession: false,
    next: {
      active: false,
      startedInSession: false,
      instructions: null,
      retainedOutcome: null,
      errorText: null
    }
  }
}

export const applyLoginStarted = (instructions: LoginInstructionsView): HeadlessLoginState => ({
  active: true,
  startedInSession: true,
  instructions,
  retainedOutcome: null,
  errorText: null
})
