# Security Policy

## Local-First Privacy Model

MailBridge is designed to run **entirely on your own computer**:

- **Loopback-only binding:** The HTTP server binds strictly to local loopback (`127.0.0.1` and `::1`), never to external network interfaces.
- **Least-privilege OAuth scopes:**
  - Source (Google Workspace): `https://www.googleapis.com/auth/gmail.readonly` — MailBridge cannot modify, trash, or delete anything in your source account.
  - Destination (Personal Gmail): `https://www.googleapis.com/auth/gmail.modify` — allows inserting migrated mail, managing labels, and moving duplicates to Trash. MailBridge never requests `https://mail.google.com/` and cannot permanently hard-delete messages.
- **Local storage only:** OAuth credentials (`data/credentials.json`), tokens (`data/tokens.json`), and the local index/ledger (`data/state.sqlite`) are written with `0600` permissions on POSIX systems and are excluded from git via `.gitignore`.
- **Zero telemetry:** MailBridge makes outbound network requests **only** to Google's OAuth2 and Gmail APIs (`oauth2.googleapis.com`, `gmail.googleapis.com`). Email bodies and tokens are never logged.

## Reporting a Vulnerability

If you discover a security vulnerability, please **do not** open a public GitHub issue. Instead, report it privately via [GitHub Security Advisories](https://github.com/krismccabe87/mailbridge/security/advisories/new) so it can be investigated and patched before disclosure.
