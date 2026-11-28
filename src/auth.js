import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { google } from 'googleapis';

/**
 * Source (Workspace) is strictly read-only so this tool can never modify or
 * delete anything in the source mailbox.
 * Destination (Personal Gmail) uses gmail.modify (allows insert, label creation,
 * label updates, and moving duplicates to Trash — cannot permanently hard-delete).
 */
export const SCOPES = {
  source: [
    'https://www.googleapis.com/auth/gmail.readonly',
  ],
  dest: [
    'https://www.googleapis.com/auth/gmail.modify',
  ],
};

export class AuthManager {
  constructor(dataDir, port = 3456) {
    this.dataDir = dataDir;
    this.port = port;
    this.credentialsPath = path.join(dataDir, 'credentials.json');
    this.tokensPath = path.join(dataDir, 'tokens.json');
    this.pendingStates = new Map(); // state -> { account, createdAt }
    fs.mkdirSync(dataDir, { recursive: true });
  }

  getRedirectUri() {
    return `http://localhost:${this.port}/auth/callback`;
  }

  hasCredentials() {
    return Boolean(this.loadCredentials());
  }

  loadCredentials() {
    // Allow dropping credentials.json either in data/ or in the repo root
    const candidates = [
      this.credentialsPath,
      path.join(path.dirname(this.dataDir), 'credentials.json'),
    ];
    for (const file of candidates) {
      if (!fs.existsSync(file)) continue;
      try {
        const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
        const config = raw.web || raw.installed || raw;
        if (config.client_id && config.client_secret) {
          return {
            clientId: config.client_id,
            clientSecret: config.client_secret,
            projectId: config.project_id || null,
            type: raw.web ? 'web' : raw.installed ? 'installed' : 'custom',
          };
        }
      } catch {
        // Ignore malformed file and continue checking
      }
    }
    return null;
  }

  saveCredentials(rawJson) {
    const parsed = typeof rawJson === 'string' ? JSON.parse(rawJson) : rawJson;
    const config = parsed.web || parsed.installed || parsed;
    if (!config?.client_id || !config?.client_secret) {
      throw new Error(
        'Invalid credentials JSON. Expected a Google OAuth 2.0 credentials file containing client_id and client_secret.'
      );
    }
    fs.writeFileSync(this.credentialsPath, JSON.stringify(parsed, null, 2), { mode: 0o600 });
    return {
      clientId: config.client_id,
      projectId: config.project_id || null,
      type: parsed.web ? 'web' : parsed.installed ? 'installed' : 'custom',
    };
  }

  _loadAllTokens() {
    if (!fs.existsSync(this.tokensPath)) return {};
    try {
      return JSON.parse(fs.readFileSync(this.tokensPath, 'utf8'));
    } catch {
      return {};
    }
  }

  _saveAllTokens(allTokens) {
    const json = JSON.stringify(allTokens, null, 2);
    const tmp = `${this.tokensPath}.tmp`;
    fs.writeFileSync(tmp, json, { mode: 0o600 });
    try {
      fs.renameSync(tmp, this.tokensPath);
    } catch (err) {
      if (err && ['EPERM', 'EBUSY', 'EACCES'].includes(err.code)) {
        fs.writeFileSync(this.tokensPath, json, { mode: 0o600 });
        try {
          fs.unlinkSync(tmp);
        } catch {
          // ignore
        }
      } else {
        throw err;
      }
    }
  }

  getStoredAccount(account) {
    const all = this._loadAllTokens();
    return all[account] || null;
  }

  disconnectAccount(account) {
    const all = this._loadAllTokens();
    delete all[account];
    this._saveAllTokens(all);
  }

  _createOAuthClient() {
    const creds = this.loadCredentials();
    if (!creds) {
      throw new Error('Google OAuth credentials not configured yet.');
    }
    return new google.auth.OAuth2(creds.clientId, creds.clientSecret, this.getRedirectUri());
  }

  createAuthUrl(account) {
    if (account !== 'source' && account !== 'dest') {
      throw new Error('Invalid account role. Expected "source" or "dest".');
    }
    const oauth2 = this._createOAuthClient();
    const state = crypto.randomBytes(24).toString('hex');

    // Prune stale pending states older than 15 minutes
    const cutoff = Date.now() - 15 * 60 * 1000;
    for (const [k, v] of this.pendingStates.entries()) {
      if (v.createdAt < cutoff) this.pendingStates.delete(k);
    }
    this.pendingStates.set(state, { account, createdAt: Date.now() });

    return oauth2.generateAuthUrl({
      access_type: 'offline',
      prompt: 'select_account consent',
      scope: SCOPES[account],
      state,
    });
  }

  async handleCallback(code, state) {
    const pending = this.pendingStates.get(state);
    if (!pending) {
      throw new Error('Invalid or expired OAuth state. Please start the sign-in again.');
    }
    this.pendingStates.delete(state);

    const { account } = pending;
    const oauth2 = this._createOAuthClient();
    const { tokens } = await oauth2.getToken(code);
    oauth2.setCredentials(tokens);

    const gmail = google.gmail({ version: 'v1', auth: oauth2 });
    const profileRes = await gmail.users.getProfile({ userId: 'me' });
    const profile = profileRes.data;

    // Prevent accidentally connecting the exact same account as both source and dest
    const otherRole = account === 'source' ? 'dest' : 'source';
    const other = this.getStoredAccount(otherRole);
    if (other?.email && profile.emailAddress && other.email.toLowerCase() === profile.emailAddress.toLowerCase()) {
      throw new Error(
        `Cannot connect ${profile.emailAddress} as both Source and Destination. Please sign into your other Google account.`
      );
    }

    const all = this._loadAllTokens();
    const prevRefresh = all[account]?.tokens?.refresh_token;
    all[account] = {
      email: profile.emailAddress,
      messagesTotal: Number(profile.messagesTotal || 0),
      threadsTotal: Number(profile.threadsTotal || 0),
      connectedAt: Date.now(),
      tokens: {
        ...tokens,
        refresh_token: tokens.refresh_token || prevRefresh,
      },
    };
    this._saveAllTokens(all);

    return {
      account,
      email: profile.emailAddress,
      messagesTotal: Number(profile.messagesTotal || 0),
      threadsTotal: Number(profile.threadsTotal || 0),
    };
  }

  getAuthenticatedClientBundle(account) {
    const stored = this.getStoredAccount(account);
    if (!stored?.tokens) {
      throw new Error(`Account "${account}" is not connected.`);
    }
    const oauth2 = this._createOAuthClient();
    oauth2.setCredentials(stored.tokens);

    const persistTokens = (newTokens) => {
      try {
        const all = this._loadAllTokens();
        if (!all[account]) return;
        all[account].tokens = {
          ...all[account].tokens,
          ...newTokens,
          refresh_token: newTokens.refresh_token || all[account].tokens.refresh_token,
        };
        this._saveAllTokens(all);
      } catch {
        // Avoid crashing background jobs on transient filesystem lock
      }
    };

    // Automatically persist refreshed tokens
    oauth2.on('tokens', persistTokens);

    // Single-flight forced refresh used if concurrent requests hit a 401 right at token expiry
    let refreshInFlight = null;
    const forceRefresh = async () => {
      if (refreshInFlight) return refreshInFlight;
      refreshInFlight = (async () => {
        const latest = this.getStoredAccount(account);
        const refreshToken = latest?.tokens?.refresh_token || oauth2.credentials?.refresh_token;
        if (!refreshToken) {
          throw new Error(
            `Google sign-in expired for ${account} and no refresh token is available. Go to Accounts & Setup and click Reconnect.`
          );
        }
        oauth2.setCredentials({ ...oauth2.credentials, refresh_token: refreshToken });
        try {
          const { credentials } = await oauth2.refreshAccessToken();
          oauth2.setCredentials({
            ...credentials,
            refresh_token: credentials.refresh_token || refreshToken,
          });
          persistTokens(credentials);
          return credentials;
        } catch (err) {
          throw new Error(
            `Google sign-in expired for ${account} (${err.message}). Go to Accounts & Setup and click Reconnect.`
          );
        }
      })().finally(() => {
        refreshInFlight = null;
      });
      return refreshInFlight;
    };

    return {
      gmail: google.gmail({ version: 'v1', auth: oauth2 }),
      forceRefresh,
    };
  }

  getAuthenticatedGmail(account) {
    return this.getAuthenticatedClientBundle(account).gmail;
  }

  async refreshProfile(account) {
    const gmail = this.getAuthenticatedGmail(account);
    const res = await gmail.users.getProfile({ userId: 'me' });
    const all = this._loadAllTokens();
    if (all[account]) {
      all[account].email = res.data.emailAddress;
      all[account].messagesTotal = Number(res.data.messagesTotal || 0);
      all[account].threadsTotal = Number(res.data.threadsTotal || 0);
      this._saveAllTokens(all);
    }
    return all[account];
  }

  getPublicStatus() {
    const creds = this.loadCredentials();
    const src = this.getStoredAccount('source');
    const dst = this.getStoredAccount('dest');
    return {
      redirectUri: this.getRedirectUri(),
      hasCredentials: Boolean(creds),
      credentialsProjectId: creds?.projectId || null,
      credentialsType: creds?.type || null,
      source: src
        ? {
            connected: true,
            email: src.email,
            messagesTotal: src.messagesTotal,
            threadsTotal: src.threadsTotal,
            connectedAt: src.connectedAt,
            scope: 'Read-only (gmail.readonly)',
          }
        : { connected: false },
      dest: dst
        ? {
            connected: true,
            email: dst.email,
            messagesTotal: dst.messagesTotal,
            threadsTotal: dst.threadsTotal,
            connectedAt: dst.connectedAt,
            scope: 'Read/Write + Trash (gmail.modify)',
          }
        : { connected: false },
    };
  }
}
