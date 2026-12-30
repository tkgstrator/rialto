# Security Policy

## Supported versions

| Version | Supported |
|---|---|
| 4.x | Yes |
| 3.x and earlier | No |

Security fixes are released on the latest 4.x version. Update to it before reporting a problem you found on an older one.

## Reporting a vulnerability

Report privately through [GitHub Security Advisories](https://github.com/tkgstrator/rialto/security/advisories/new). Do not put vulnerability details in a public issue, pull request or chat.

If that form is not available to you, open an issue that only asks for a private contact channel, with no details.

Include the version (`GET /health` reports it), how Rialto is deployed, the steps to reproduce and the impact you expect. Remove real API keys, access tokens and prompts from anything you attach.

## Response targets

These are targets, not a contractual guarantee.

| Step | Target |
|---|---|
| Acknowledge the report | 3 business days |
| First assessment and severity | 7 days |
| Fix or mitigation, critical or high | 30 days |
| Fix or mitigation, medium or low | 90 days |

Please allow a fix to be released before you disclose the problem publicly.

## Security properties

- **Credentials at rest**: account credentials stored in the database are encrypted with AES-256-GCM under `RIALTO_MASTER_KEY`. Access tokens are stored only as SHA-256 hashes.
- **Unprivileged container**: the server and the vendor CLIs run as the non-root user UID `10001`.
- **SSRF guard**: a custom upstream base URL is resolved, checked and then connected to at the checked address (DNS pinning), and redirects to another origin are refused. Link-local and cloud metadata addresses are always blocked. Private addresses need `RIALTO_ALLOW_PRIVATE_UPSTREAMS=true`.
- **Least-privilege database role**: with the bundled `compose.yaml`, the server connects as `rialto_app`, which can read and write rows but cannot change the schema. The owner credentials are used only at start-up and are then removed from the server's environment.
- **Closed by default**: `/v1` and `/v1beta` accept only issued access tokens. `/api` needs Cloudflare Access, `RIALTO_ADMIN_TOKEN` or the opt-in `RIALTO_TRUST_LOCAL=true`.

## Operator responsibilities

Rialto serves plain HTTP: put TLS in front of any remote access. CLI sign-in files in the `rialto_data` volume are live credentials and are not encrypted with `RIALTO_MASTER_KEY`, so keep that volume, database dumps and `.env` out of Git and shared backups.
