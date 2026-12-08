# Gemini subscription (Google AI Pro / Ultra)

A **Gemini** provider spends a Google AI Pro or Ultra plan instead of a pay-as-you-go API key. It
signs in with the operator's own Google account through the **gemini CLI's** OAuth client and sends
`/v1` traffic to the Gemini Code Assist backend (`cloudcode-pa.googleapis.com/v1internal`), which is
what the gemini CLI itself talks to.

This is the subscription seat. The `google` provider next to it in the Add provider rail is the
pay-as-you-go one and needs an AI Studio key.

> Using an unofficial client against a Google endpoint is Google's grey area, the same as the
> Claude Code and Codex clients Rialto already carries. Nothing here is more exposed than that.

## Adding it

**Providers -> Add provider -> Gemini -> step 2.**

1. **Sign in with Google** opens Google's consent page in a new tab and redirects to a local
   `/oauth2callback` URL. If Rialto runs remotely, the browser may show a connection error at
   that URL. Copy the URL from the address bar and paste it into the waiting Rialto card to
   complete the exchange.
2. **Import from Gemini** reads `~/.gemini/oauth_creds.json` from a machine that has already run
   `gemini` once, for installs with no reachable browser.

Both paths run the same proof before anything is stored: `:loadCodeAssist` must answer with the
account's Cloud project, and Google's userinfo endpoint must name the account. A refused token
(HTTP 401 / 403) is reported as such and nothing is written.

### The Cloud project

The backend takes every request wrapped with a project id.

- **AI Pro / Ultra** (and the free tier): Google provisions a project for the account and
  `:loadCodeAssist` returns it. Nothing to fill in.
- **Code Assist Standard / Enterprise**: Google returns none. Paste your own project id into the
  **Cloud project** field before signing in or importing. Without one the account is refused, and a
  project typed against an account Google does not know is refused too.

## How requests are shaped

Unlike Claude and Codex, which pass the caller's request through almost unchanged, the Code Assist
backend takes a **Gemini** `generateContent` body wrapped as `{ model, project, request }`. The
`gemini-code-assist-oauth` transformer does that conversion itself and is the provider's whole chain
(`ApiStyle.gemini_code_assist`).

Requests go out with the gemini CLI's user agent and no `recordCodeAssistMetrics`, i.e. the official
client's shape. Streaming uses `:streamGenerateContent?alt=sse`.

Any inbound surface reaches it, because the transformer converts from the unified body: a Claude
Code client pointed at Rialto drives a Gemini account exactly like a Gemini client does.

## Quota

Google meters Code Assist **per model, per day**, and reports what is left
(`:retrieveUserQuota` -> `remainingFraction`).

- Activity -> Usage shows one row per model with the day's percentage used.
- The quota table (`SubAccountQuota`) stores every model separately in `scopedWindows`, so the
  account picker skips an account whose window for *this* model is spent without punishing it for
  another model's window.
- The account-wide slots carry the **tightest** model's used percentage, so an account whose last
  usable model is spent never reads as free to the budget.
- There is no 5-hour or weekly window for Gemini; every window is a daily one.

## Refreshing tokens

Google's refresh token does not rotate, so there is no rotation race. One refresh at a time is still
shared per account between the proxy, the usage poller and the profile sync.

## Export

`POST /api/oauth/export-credentials` with `{ "provider": "gemini" }` returns the active account in
`~/.gemini/oauth_creds.json` shape plus `project_id`, so the file imports into another Rialto (or
the gemini CLI) without hand-editing.
