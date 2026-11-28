# Contributing to MailBridge

Contributions, bug reports, and improvements are very welcome!

## Local Development

```bash
git clone https://github.com/krismccabe87/mailbridge.git
cd mailbridge
npm install
npm test
npm start
```

## Project Layout

- `src/index.js` — Local loopback HTTP server entrypoint (`127.0.0.1` & `::1`)
- `src/server.js` — Express REST routes, OAuth routes, CSV export, SSE stream
- `src/auth.js` — OAuth2 client management, CSRF state validation, single-flight token refresh
- `src/gmail-client.js` — Gmail API wrapper, per-user token-bucket `QuotaLimiter`, adaptive cooldown, media upload
- `src/fingerprint.js` — Message-ID normalization, canonical RFC 5322 + attachment SHA-256 hashing, keeper selection, label merging
- `src/engine.js` — Incremental indexing, strict deduplication, destination cleanup + Undo, resumable migration
- `src/db.js` — Pure-WASM SQLite (`sql.js`) state store
- `public/` — Zero-build Vanilla HTML/CSS/JS web UI
- `test/` — Node built-in test runner (`node --test`) suites

## Guidelines

1. **Keep it local-first & dependency-light:** Avoid adding telemetry, external servers, or native C++ build dependencies (so `npm install` works cleanly on Windows, macOS, and Linux).
2. **Never widen OAuth scopes unnecessarily:** Keep Source strictly `gmail.readonly` and Destination strictly `gmail.modify` (Trash-only safety net, never permanent delete).
3. **Add tests for bug fixes and new behavior:** Ensure `npm test` passes cleanly before opening a Pull Request.
4. **Never commit credentials or mailbox data:** Keep `data/`, `credentials.json`, and `tokens.json` out of commits.
