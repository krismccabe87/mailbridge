# MailBridge

[![CI](https://github.com/krismccabe87/mailbridge/actions/workflows/ci.yml/badge.svg)](https://github.com/krismccabe87/mailbridge/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js >= 18](https://img.shields.io/badge/Node.js-%3E%3D18-339933.svg)](https://nodejs.org)

A **local-first web application** for migrating all emails, attachments, labels, threads, and original timestamps from **Google Workspace** to **Personal Gmail** (or between any two Gmail accounts)—with built-in **strict deduplication**.

---

## Why MailBridge?

- **Gmail retired POP3 fetching ("Check mail from other accounts")** for new setups in 2026.
- **IMAP-based migration tools** (Thunderbird, `imapsync`) hit Gmail’s **500 MB/day IMAP upload cap**, making multi-gigabyte mailboxes painfully slow.
- **MailBridge uses the official Gmail API** (`users.messages.insert` with RFC 5322 media upload) directly from your own machine—preserving attachments up to **150 MB**, original dates, read/starred states, threads, and nested labels, with zero third-party servers.

---

## Features

- **100% Local & Private:** Binds strictly to local loopback (`127.0.0.1` and `::1`). Your OAuth tokens, credentials, and SQLite progress database stay on your computer in `./data/` and never touch an external server.
- **Least-Privilege Safety:**
  - **Source (Workspace):** Strictly `gmail.readonly`—MailBridge cannot modify or delete anything in your source account.
  - **Destination (Personal Gmail):** `gmail.modify` only—never requests full permanent-delete (`https://mail.google.com/`) access.
- **Two-Layer Built-In Deduplication:**
  1. **Skip identical emails during migration:** Indexes your destination mailbox first and skips identical emails automatically. In **Strict Mode** (default), verifies both RFC 5322 `Message-ID` **and** a canonical SHA-256 hash of headers (`From`, `To`, `Cc`, `Subject`, `Date`), body text/HTML, and every attachment’s SHA-256 digest (ignoring `Received:` transport hops), protecting against false-positive `Message-ID` collisions.
  2. **Clean existing duplicates in destination:** Scans your destination mailbox for groups of 2, 3, or more identical copies, keeps the single best copy, **merges any missing user labels & stars onto the kept email**, and moves the remaining duplicates to **Gmail Trash** (30-day Gmail recovery + one-click **Undo** button inside the UI).
- **Built for Large, Multi-Hour Migrations:**
  - Per-account token-bucket `QuotaLimiter` paces requests smoothly under Google’s 15,000 quota units/minute/user limit, with shared adaptive cooldown and automatic recovery.
  - Automatic single-flight OAuth access-token refresh on HTTP 401 so multi-hour migrations run uninterrupted.
  - Incremental SQLite checkpointing (`sql.js`—pure WASM, zero native C++ build tools needed on Windows, macOS, or Linux).
  - Dry Run preview mode, optional Gmail search query filter (e.g. `after:2021/01/01`), Pause/Resume, failed-item retry, and CSV audit report export.

---

## Installation & Setup

### Step 1 — Install Node.js 18+

Check if Node.js and `npm` are already installed:

```bash
node -v
npm -v
```

If `node` or `npm` is not found:

- **Windows (PowerShell):**
  ```powershell
  winget install OpenJS.NodeJS.LTS
  ```
  > **Important on Windows:** After installation completes, **close and reopen PowerShell** so `npm` is added to your `PATH` (or download the installer from [nodejs.org](https://nodejs.org)).
- **macOS:**
  ```bash
  brew install node
  ```
  *(Or download the LTS installer from [nodejs.org](https://nodejs.org).)*
- **Linux (Debian/Ubuntu):**
  ```bash
  sudo apt update && sudo apt install -y nodejs npm
  ```

### Step 2 — Clone, Install & Launch MailBridge

```bash
git clone https://github.com/krismccabe87/mailbridge.git
cd mailbridge
npm install
npm start
```

> **Windows PowerShell tip:** If PowerShell blocks `npm` due to script execution policy, run `npm.cmd install` and `npm.cmd start` instead.

Once started, you will see:
```text
MailBridge (Workspace -> Personal Gmail Migrator & Deduplicator)
Open in browser: http://localhost:3456
Direct IPv4 URL: http://127.0.0.1:3456
```

Open **http://localhost:3456** in your browser.

---

### Step 3 — One-Time Google Cloud OAuth Setup (~3 minutes)

Because MailBridge runs privately on your own computer with your own accounts, you create a free personal OAuth client in Google Cloud Console:

1. **Create a project & enable Gmail API:**
   - Open [Google Cloud Console — Gmail API](https://console.cloud.google.com/apis/library/gmail.googleapis.com).
   - Create a new project (e.g., `MailBridge`) and click **Enable** on the **Gmail API**.
2. **Configure OAuth Audience (Testing Mode):**
   - In the left menu, go to **Google Auth Platform → Audience** (or **APIs & Services → OAuth consent screen**).
   - Choose **External** and leave Publishing status in **Testing** (no Google app verification needed).
   - Under **Test users**, add **both** email addresses:
     - Your **Google Workspace** email address (source)
     - Your **Personal Gmail** email address (destination)
3. **Create a Web Application OAuth Client:**
   - Go to **Google Auth Platform → Clients → Create Client** (or **Credentials → Create Credentials → OAuth client ID**).
   - Application type: **Web application**
   - Under **Authorized redirect URIs**, click **Add URI** and enter:
     ```text
     http://localhost:3456/auth/callback
     ```
   - Click **Create**, then click **Download JSON**.
4. **Load credentials into MailBridge:**
   - Back at **http://localhost:3456**, drag and drop the downloaded JSON file onto the upload box (or save it manually as `data/credentials.json`).
5. **Connect both accounts:**
   - Click **Connect Workspace** and sign into your source Google Workspace account.
   - Click **Connect Personal Gmail** and sign into your destination Gmail account.
   - *(Google will display an "App isn't verified" screen because you're using your own personal Cloud project in Testing mode—click **Advanced → Go to MailBridge (unsafe)** to approve your own client.)*

---

## Recommended Migration Workflow

1. **Clean existing destination duplicates (Optional):**
   - Open the **Deduplicate Destination** tab and click **Scan Destination for Duplicates**.
   - Review the preview table (copy counts, attachments, and labels that will be merged onto the kept copy).
   - Click **Move Duplicates to Trash**. You can restore everything with one click via **Undo Last Cleanup** or from Gmail Trash within 30 days.
2. **Run a Dry Run preview:**
   - Open the **Migrate** tab.
   - Choose your options:
     - **Skip identical emails already in Personal Gmail** *(on by default)*
     - **Strict** (Message-ID + canonical content & attachment SHA-256) or **Fast** (Message-ID only)
     - Optional **Label Prefix** (e.g. `Workspace` turns `Clients/Acme` into `Workspace/Clients/Acme`)
     - Optional **Tag Label** (default `Migrated-Workspace` so you can easily find all migrated mail)
     - Optional **Source Search Filter** (e.g. `after:2021/01/01` or leave blank for all mail)
   - Click **Dry Run (Preview Only)** to confirm counts without writing anything.
3. **Start / Resume Migration:**
   - Click **Start / Resume Migration**. You can pause or close MailBridge at any time and resume later—already-migrated messages and indexed metadata are cached locally in SQLite.
4. **Verify your migrated mail in Gmail:**
   - Migrated emails preserve their original read, archived, and sent states—so Gmail’s unread **Inbox** counter won’t jump for already-read mail.
   - Search **`label:Migrated-Workspace`** (or check **All Mail**) in Personal Gmail to view all migrated emails and attachments.
5. **Clean up when finished:**
   - Download the full audit log via **Migrate → Export CSV** if desired.
   - Delete `./data/` to remove local OAuth tokens and the SQLite cache, and optionally revoke the OAuth app in your Google Account security settings.

---

## Configuration & Troubleshooting

| Issue | Solution |
| --- | --- |
| **Port `3456` already in use** | Start on another port: `PORT=4000 npm start` (macOS/Linux) or `$env:PORT=4000; npm start` (PowerShell), and add `http://localhost:4000/auth/callback` to your OAuth client redirect URIs. |
| **Windows: `npm` not recognized after installing Node** | Close and reopen PowerShell (or run `$env:Path = [System.Environment]::GetEnvironmentVariable("Path","Machine") + ";" + [System.Environment]::GetEnvironmentVariable("Path","User")`). |
| **Windows: PowerShell execution policy blocks `npm`** | Use `npm.cmd install` and `npm.cmd start`. |
| **Gmail quota cooldown messages** | Completely normal on large mailboxes (10,000+ emails). MailBridge automatically paces under Google's 15,000 units/minute/user cap, pauses briefly if needed, and resumes on its own. |
| **Access blocked / 403 during Google sign-in** | Verify that **both** email addresses are added under **Google Auth Platform → Audience → Test users** in Google Cloud Console. |

---

## Security & Testing

See [SECURITY.md](SECURITY.md) for the full local-only threat model and [CONTRIBUTING.md](CONTRIBUTING.md) for development guidelines.

```bash
npm test
```

## License

[MIT](LICENSE)
