const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

const state = {
  status: null,
  events: [],
  dedupeGroups: [],
  selectedGroupIds: new Set(),
  credsExpanded: true,
};

function fmtNum(n) {
  return Number(n || 0).toLocaleString();
}

function fmtBytes(bytes) {
  const b = Number(bytes || 0);
  if (b < 1024) return `${b} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let val = b / 1024;
  let i = 0;
  while (val >= 1024 && i < units.length - 1) {
    val /= 1024;
    i += 1;
  }
  return `${val.toFixed(val >= 100 ? 0 : 1)} ${units[i]}`;
}

function fmtEta(seconds) {
  if (seconds == null || !Number.isFinite(seconds)) return '';
  if (seconds < 60) return `${seconds}s left`;
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  if (mins < 60) return `${mins}m ${secs}s left`;
  const hrs = Math.floor(mins / 60);
  return `${hrs}h ${mins % 60}m left`;
}

function fmtTime(ts) {
  const d = new Date(ts);
  return d.toLocaleTimeString([], { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function toast(message, kind = 'info') {
  const container = $('#toast-container');
  const el = document.createElement('div');
  el.className = `toast toast-${kind}`;
  el.textContent = message;
  container.appendChild(el);
  setTimeout(() => {
    el.remove();
  }, 4200);
}

function confirmDialog(title, body, confirmText = 'Confirm') {
  return new Promise((resolve) => {
    const modal = $('#confirm-modal');
    $('#modal-title').textContent = title;
    $('#modal-body').textContent = body;
    $('#modal-confirm').textContent = confirmText;
    modal.classList.remove('hidden');

    const cleanup = (result) => {
      modal.classList.add('hidden');
      $('#modal-cancel').removeEventListener('click', onCancel);
      $('#modal-confirm').removeEventListener('click', onConfirm);
      resolve(result);
    };
    const onCancel = () => cleanup(false);
    const onConfirm = () => cleanup(true);

    $('#modal-cancel').addEventListener('click', onCancel);
    $('#modal-confirm').addEventListener('click', onConfirm);
  });
}

async function api(url, options = {}) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

// ---- Tab Navigation ----
function switchTab(tabName) {
  $$('.nav-tab').forEach((btn) => {
    const active = btn.dataset.tab === tabName;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  });
  $$('.tab-panel').forEach((panel) => {
    panel.classList.toggle('active', panel.id === `panel-${tabName}`);
  });
  if (tabName === 'dedupe') loadDedupeGroups();
  if (tabName === 'migrate') loadFailedMigrations();
}

$$('.nav-tab').forEach((btn) => {
  btn.addEventListener('click', () => switchTab(btn.dataset.tab));
});

// ---- Render Status ----
function renderStatus(data) {
  state.status = data;
  const { auth, index, migration, dedupe, job, settings } = data;
  const busy = Boolean(job && job.status === 'running');

  // Redirect URI
  $('#redirect-uri-code').textContent = auth.redirectUri;

  // Credentials state
  const credsBadge = $('#creds-status-badge');
  const toggleBtn = $('#btn-toggle-creds');
  if (auth.hasCredentials) {
    credsBadge.textContent = auth.credentialsProjectId
      ? `Configured (${auth.credentialsProjectId})`
      : 'Configured';
    credsBadge.className = 'status-badge success';
    toggleBtn.classList.remove('hidden');
    if (state.credsExpanded && auth.source.connected && auth.dest.connected) {
      state.credsExpanded = false;
    }
    $('#creds-body').classList.toggle('hidden', !state.credsExpanded);
  } else {
    credsBadge.textContent = 'Not configured';
    credsBadge.className = 'status-badge warn';
    toggleBtn.classList.add('hidden');
    state.credsExpanded = true;
    $('#creds-body').classList.remove('hidden');
  }

  // Source account card
  renderAccountCard('source', auth.source, index.source, auth.hasCredentials, busy);
  // Destination account card
  renderAccountCard('dest', auth.dest, index.dest, auth.hasCredentials, busy);

  const bothConnected = auth.source.connected && auth.dest.connected;
  $('#btn-index-both').disabled = !bothConnected || busy;

  // Migrate KPIs & buttons
  $('#kpi-migrated').textContent = fmtNum(migration.migrated);
  $('#kpi-skipped').textContent = fmtNum(migration.skipped_duplicate);
  $('#kpi-failed').textContent = fmtNum(migration.failed);
  $('#kpi-bytes').textContent = fmtBytes(migration.migratedBytes);

  $('#btn-migrate-dryrun').disabled = !bothConnected || busy;
  $('#btn-migrate-start').disabled = !bothConnected || busy;
  $('#btn-retry-failed').classList.toggle('hidden', migration.failed === 0);
  $('#btn-retry-failed').disabled = busy;
  $('#btn-reset-ledger').disabled = busy;

  // Hydrate saved migration form defaults once
  if (settings && !state.settingsHydrated) {
    state.settingsHydrated = true;
    $('#opt-query').value = settings.query || '';
    $('#opt-label-prefix').value = settings.labelPrefix || '';
    $('#opt-tag-label').value = settings.migrationTagLabel ?? 'Migrated-Workspace';
    $('#opt-skip-dups').checked = settings.skipDuplicates !== false;
    $('#opt-match-mode').value = settings.matchMode || 'strict';
    $('#opt-merge-skipped').checked = Boolean(settings.mergeLabelsOnSkipped);
    $('#opt-dedupe-first').checked = Boolean(settings.dedupeDestFirst);
    $('#opt-include-spam-trash').checked = Boolean(settings.includeSpamTrash);
    $('#opt-concurrency').value = String(settings.concurrency || 3);
  }

  // Dedupe KPIs & buttons
  $('#dedupe-kpi-groups').textContent = fmtNum(dedupe.pendingGroups);
  $('#dedupe-kpi-removals').textContent = fmtNum(dedupe.pendingRemovals);
  $('#dedupe-kpi-cleaned').textContent = fmtNum(dedupe.cleanedRemovals);

  const badge = $('#dedupe-tab-badge');
  if (dedupe.pendingRemovals > 0) {
    badge.textContent = fmtNum(dedupe.pendingRemovals);
    badge.classList.remove('hidden');
  } else {
    badge.classList.add('hidden');
  }

  $('#btn-dedupe-scan').disabled = !auth.dest.connected || busy;
  $('#btn-dedupe-execute').disabled = !auth.dest.connected || busy || dedupe.pendingGroups === 0;
  $('#btn-dedupe-undo').classList.toggle('hidden', dedupe.cleanedGroups === 0);
  $('#btn-dedupe-undo').disabled = busy;

  renderJobBanner(job);
}

function renderAccountCard(role, info, idxStats, hasCreds, busy) {
  const card = $(`#card-${role}`);
  const badge = $(`#${role}-status-badge`);
  const emailEl = $(`#${role}-email`);
  const metrics = $(`#${role}-metrics`);
  const connectBtn = $(`#btn-connect-${role}`);
  const disconnectBtn = $(`#btn-disconnect-${role}`);

  if (info.connected) {
    card.classList.add('connected');
    badge.textContent = 'Connected';
    badge.className = 'status-badge success';
    emailEl.textContent = info.email;
    emailEl.className = 'account-email connected-email';
    metrics.classList.remove('hidden');
    $(`#${role}-gmail-total`).textContent = fmtNum(info.messagesTotal);
    $(`#${role}-indexed-total`).textContent = fmtNum(idxStats.total);
    connectBtn.textContent = 'Reconnect';
    connectBtn.classList.remove('btn-primary');
    connectBtn.classList.add('btn-secondary', 'btn-sm');
    disconnectBtn.classList.remove('hidden');
    disconnectBtn.disabled = busy;
  } else {
    card.classList.remove('connected');
    badge.textContent = 'Not connected';
    badge.className = 'status-badge neutral';
    emailEl.textContent =
      role === 'source'
        ? 'Sign in to read emails, labels, and attachments'
        : 'Sign in to receive migrated mail & run deduplication';
    emailEl.className = 'account-email muted';
    metrics.classList.add('hidden');
    connectBtn.textContent = role === 'source' ? 'Connect Workspace' : 'Connect Personal Gmail';
    connectBtn.classList.add('btn-primary');
    connectBtn.classList.remove('btn-secondary', 'btn-sm');
    disconnectBtn.classList.add('hidden');
  }

  connectBtn.classList.toggle('disabled', !hasCreds || busy);
}

function showResultBanner(kind, title, message) {
  const banner = $('#job-result-banner');
  banner.className = `result-banner kind-${kind}`;
  $('#result-banner-title').textContent = title;
  $('#result-banner-message').textContent = message;
  banner.classList.remove('hidden');
}

$('#btn-dismiss-result').addEventListener('click', () => {
  $('#job-result-banner').classList.add('hidden');
});

function renderJobBanner(job) {
  const bar = $('#active-job-bar');
  if (!job || job.status !== 'running') {
    bar.classList.add('hidden');
    return;
  }

  // Hide previous finished banner once a new job starts running
  $('#job-result-banner').classList.add('hidden');
  bar.classList.remove('hidden');
  $('#job-label').textContent = job.label;

  const phaseLabels = {
    starting: 'Starting…',
    listing_source: 'Listing Workspace messages…',
    indexing_source: 'Indexing Workspace metadata…',
    listing_dest: 'Listing Personal Gmail messages…',
    indexing_dest: 'Indexing Personal Gmail metadata…',
    loading_labels: 'Loading Gmail labels…',
    verifying_duplicates: 'Verifying duplicate content & attachment hashes…',
    cleaning_duplicates: 'Merging labels & moving duplicates to Trash…',
    restoring_duplicates: 'Restoring messages from Trash…',
    syncing_labels: 'Syncing label hierarchy…',
    migrating: job.stats?.dryRun ? 'Running dry-run preview…' : 'Migrating emails & attachments…',
  };
  const phaseEl = $('#job-phase');
  if (job.cooldownMessage) {
    phaseEl.textContent = job.cooldownMessage;
    phaseEl.classList.add('cooldown');
  } else {
    phaseEl.textContent = phaseLabels[job.phase] || job.phase;
    phaseEl.classList.remove('cooldown');
  }

  const pct = job.total > 0 ? Math.min(100, Math.round((job.done / job.total) * 100)) : 12;
  $('#job-progress-fill').style.width = `${pct}%`;

  const metaParts = [];
  if (job.total > 0) {
    metaParts.push(`${fmtNum(job.done)} / ${fmtNum(job.total)} (${pct}%)`);
  } else if (job.done > 0) {
    metaParts.push(`${fmtNum(job.done)} found`);
  }
  if (job.stats?.msgsPerSec) metaParts.push(`${job.stats.msgsPerSec} msg/s`);
  if (job.stats?.etaSec != null) metaParts.push(fmtEta(job.stats.etaSec));
  $('#job-meta').textContent = metaParts.join(' · ');

  const statsEl = $('#job-stats-row');
  const s = job.stats || {};
  const pills = [];
  if (job.type === 'migrate') {
    if (s.dryRun) {
      pills.push(`Would migrate: <strong>${fmtNum(s.wouldMigrate)}</strong>`);
    } else {
      pills.push(`Migrated: <strong>${fmtNum(s.migrated)}</strong> (${fmtBytes(s.bytesTransferred)})`);
    }
    pills.push(`Skipped identical: <strong>${fmtNum(s.skippedDuplicate)}</strong>`);
    if (s.skippedAlreadyMigrated) pills.push(`Already migrated: <strong>${fmtNum(s.skippedAlreadyMigrated)}</strong>`);
    if (s.destDedupeTrashed) pills.push(`Dest duplicates trashed: <strong>${fmtNum(s.destDedupeTrashed)}</strong>`);
    if (s.failed) pills.push(`<span class="text-danger">Failed: <strong>${fmtNum(s.failed)}</strong></span>`);
  } else if (job.type === 'dedupe_scan') {
    pills.push(`Verified duplicate groups: <strong>${fmtNum(s.verifiedGroups)}</strong>`);
    pills.push(`Extras to remove: <strong>${fmtNum(s.totalRemovals)}</strong>`);
    if (s.falsePositivesAvoided) pills.push(`Non-identical collisions safely ignored: <strong>${fmtNum(s.falsePositivesAvoided)}</strong>`);
  } else if (job.type === 'dedupe_execute') {
    pills.push(`Groups cleaned: <strong>${fmtNum(s.cleanedGroups)}</strong>`);
    pills.push(`Moved to Trash: <strong>${fmtNum(s.trashedCount)}</strong>`);
    pills.push(`Labels merged: <strong>${fmtNum(s.labelsMerged)}</strong>`);
  }
  statsEl.innerHTML = pills.join('');
  $('#btn-cancel-job').disabled = Boolean(job.cancelling);
  $('#btn-cancel-job').textContent = job.cancelling ? 'Pausing…' : 'Pause / Stop';
}

// ---- Loaders ----
async function refreshStatus() {
  try {
    const data = await api('/api/status');
    renderStatus(data);
  } catch (err) {
    toast(`Failed loading status: ${err.message}`, 'error');
  }
}

async function loadEvents() {
  try {
    const data = await api('/api/events?limit=200');
    state.events = data.events || [];
    renderEvents();
  } catch {
    // ignore transient errors
  }
}

function renderEvents() {
  const filter = $('#log-filter').value;
  const container = $('#activity-log');
  const filtered = filter ? state.events.filter((e) => e.category === filter) : state.events;

  if (filtered.length === 0) {
    container.innerHTML = '<div class="muted-sm" style="padding:20px;text-align:center">No activity logged yet.</div>';
    return;
  }

  container.innerHTML = filtered
    .map(
      (ev) => `
      <div class="log-row level-${escapeHtml(ev.level)}">
        <span class="log-ts">${fmtTime(ev.ts)}</span>
        <span class="log-cat">${escapeHtml(ev.category)}</span>
        <span class="log-msg">${escapeHtml(ev.message)}</span>
      </div>`
    )
    .join('');
}

async function loadFailedMigrations() {
  try {
    const data = await api('/api/migrate/failed');
    const items = data.items || [];
    const card = $('#failed-card');
    card.classList.toggle('hidden', items.length === 0);
    if (items.length === 0) return;
    $('#failed-tbody').innerHTML = items
      .map(
        (item) => `
        <tr>
          <td><strong>${escapeHtml(item.subject || '(No subject)')}</strong></td>
          <td class="muted-sm">${escapeHtml(item.from_addr || '')}</td>
          <td class="text-danger mono" style="font-size:12px">${escapeHtml(item.reason || 'Unknown error')}</td>
        </tr>`
      )
      .join('');
  } catch {
    // ignore
  }
}

async function loadDedupeGroups() {
  try {
    const status = $('#dedupe-status-filter').value;
    const q = $('#dedupe-search').value.trim();
    const qs = new URLSearchParams();
    if (status) qs.set('status', status);
    if (q) qs.set('q', q);

    const data = await api(`/api/dedupe/groups?${qs.toString()}`);
    state.dedupeGroups = data.groups || [];
    state.selectedGroupIds.clear();
    $('#dedupe-select-all').checked = false;
    renderDedupeTable();
  } catch (err) {
    toast(`Failed loading duplicate groups: ${err.message}`, 'error');
  }
}

function renderDedupeTable() {
  const tbody = $('#dedupe-tbody');
  const groups = state.dedupeGroups;

  if (groups.length === 0) {
    tbody.innerHTML =
      '<tr><td colspan="5" class="empty-cell">No duplicate groups match this filter.</td></tr>';
    updateExecuteButtonLabel();
    return;
  }

  $('#dedupe-table-subtitle').textContent = `Showing ${fmtNum(groups.length)} duplicate group(s). Each group keeps 1 copy and moves the extras to Gmail Trash.`;

  tbody.innerHTML = groups
    .map((g) => {
      const canSelect = g.status === 'pending';
      const checked = state.selectedGroupIds.has(g.id) ? 'checked' : '';
      const attachBadge =
        g.attachmentCount > 0
          ? `<span class="chip chip-attach">${g.attachmentCount} attachment${g.attachmentCount === 1 ? '' : 's'}</span>`
          : '';
      const mergeChips = (g.labelsToMerge || [])
        .map((l) => `<span class="chip chip-merge">+ ${escapeHtml(l.name || l)}</span>`)
        .join('');
      const statusClass =
        g.status === 'cleaned'
          ? 'success'
          : g.status === 'pending'
          ? 'warn'
          : g.status === 'failed'
          ? 'danger'
          : 'neutral';

      return `
        <tr>
          <td class="col-check">
            <input type="checkbox" class="dedupe-row-check" data-id="${g.id}" ${checked} ${canSelect ? '' : 'disabled'} />
          </td>
          <td>
            <span class="email-subject">${escapeHtml(g.subject || '(No subject)')}</span>
            <div class="email-meta">
              <span>${escapeHtml(g.fromAddr || 'Unknown sender')}</span>
              ${g.dateHeader ? `<span>&middot; ${escapeHtml(g.dateHeader)}</span>` : ''}
              ${attachBadge}
            </div>
          </td>
          <td class="mono" style="white-space:nowrap">
            <strong>${g.totalCopies}</strong> copies
            <div class="muted-sm">keep 1, trash ${g.totalCopies - 1}</div>
          </td>
          <td>${mergeChips || '<span class="muted-sm">None needed</span>'}</td>
          <td>
            <span class="status-badge ${statusClass}">${escapeHtml(g.status)}</span>
            ${g.error ? `<div class="text-danger" style="font-size:11.5px;margin-top:4px">${escapeHtml(g.error)}</div>` : ''}
          </td>
        </tr>`;
    })
    .join('');

  $$('.dedupe-row-check').forEach((cb) => {
    cb.addEventListener('change', () => {
      const id = Number(cb.dataset.id);
      if (cb.checked) state.selectedGroupIds.add(id);
      else state.selectedGroupIds.delete(id);
      updateExecuteButtonLabel();
    });
  });

  updateExecuteButtonLabel();
}

function updateExecuteButtonLabel() {
  const btn = $('#btn-dedupe-execute');
  const count = state.selectedGroupIds.size;
  if (count > 0) {
    btn.textContent = `Move Selected (${count} groups) to Trash`;
  } else {
    const pendingRemovals = state.status?.dedupe?.pendingRemovals || 0;
    btn.textContent =
      pendingRemovals > 0
        ? `Move All ${fmtNum(pendingRemovals)} Duplicates to Trash`
        : 'Move Duplicates to Trash';
  }
}

// ---- Credentials Handlers ----
$('#btn-copy-redirect').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText($('#redirect-uri-code').textContent);
    toast('Redirect URI copied to clipboard', 'success');
  } catch {
    toast('Could not copy automatically — please copy the URI manually.', 'error');
  }
});

$('#btn-toggle-creds').addEventListener('click', () => {
  state.credsExpanded = !state.credsExpanded;
  $('#creds-body').classList.toggle('hidden', !state.credsExpanded);
});

async function submitCredentialsText(text) {
  try {
    const parsed = JSON.parse(text);
    await api('/api/credentials', {
      method: 'POST',
      body: JSON.stringify({ credentials: parsed }),
    });
    $('#creds-json-input').value = '';
    toast('Google OAuth credentials saved locally!', 'success');
    await refreshStatus();
  } catch (err) {
    toast(err.message, 'error');
  }
}

$('#btn-save-creds').addEventListener('click', () => {
  const text = $('#creds-json-input').value.trim();
  if (!text) {
    toast('Paste your credentials JSON or drop the file above.', 'error');
    return;
  }
  submitCredentialsText(text);
});

const dropzone = $('#creds-dropzone');
const fileInput = $('#creds-file-input');

fileInput.addEventListener('change', async () => {
  const file = fileInput.files?.[0];
  if (!file) return;
  const text = await file.text();
  await submitCredentialsText(text);
  fileInput.value = '';
});

dropzone.addEventListener('dragover', (e) => {
  e.preventDefault();
  dropzone.classList.add('dragover');
});
dropzone.addEventListener('dragleave', () => dropzone.classList.remove('dragover'));
dropzone.addEventListener('drop', async (e) => {
  e.preventDefault();
  dropzone.classList.remove('dragover');
  const file = e.dataTransfer?.files?.[0];
  if (!file) return;
  const text = await file.text();
  await submitCredentialsText(text);
});

// ---- Account Actions ----
['source', 'dest'].forEach((role) => {
  $(`#btn-disconnect-${role}`).addEventListener('click', async () => {
    const ok = await confirmDialog(
      `Disconnect ${role === 'source' ? 'Workspace' : 'Personal Gmail'}?`,
      'This only removes the local OAuth token on this computer. No emails are deleted.',
      'Disconnect'
    );
    if (!ok) return;
    try {
      await api(`/api/auth/disconnect/${role}`, { method: 'POST' });
      toast('Account disconnected', 'info');
      await refreshStatus();
    } catch (err) {
      toast(err.message, 'error');
    }
  });
});

$('#btn-index-both').addEventListener('click', async () => {
  try {
    await api('/api/index', { method: 'POST', body: JSON.stringify({ account: 'both' }) });
    toast('Refreshing mailbox indexes…', 'info');
  } catch (err) {
    toast(err.message, 'error');
  }
});

// ---- Migration Actions ----
function readMigrationOptions(dryRun) {
  return {
    query: $('#opt-query').value.trim(),
    includeSpamTrash: $('#opt-include-spam-trash').checked,
    labelPrefix: $('#opt-label-prefix').value.trim(),
    migrationTagLabel: $('#opt-tag-label').value.trim(),
    skipDuplicates: $('#opt-skip-dups').checked,
    matchMode: $('#opt-match-mode').value,
    mergeLabelsOnSkipped: $('#opt-merge-skipped').checked,
    dedupeDestFirst: $('#opt-dedupe-first').checked,
    concurrency: Number($('#opt-concurrency').value || 3),
    dryRun,
  };
}

$('#btn-migrate-dryrun').addEventListener('click', async () => {
  try {
    await api('/api/migrate/start', {
      method: 'POST',
      body: JSON.stringify(readMigrationOptions(true)),
    });
    toast('Dry run started — no emails will be written.', 'info');
  } catch (err) {
    toast(err.message, 'error');
  }
});

$('#btn-migrate-start').addEventListener('click', async () => {
  const opts = readMigrationOptions(false);
  const ok = await confirmDialog(
    'Start Email Migration?',
    `Emails and attachments will be copied from Workspace to Personal Gmail${opts.skipDuplicates ? ' (identical emails already in Personal Gmail will be skipped)' : ''}. You can pause and resume at any time.`,
    'Start Migration'
  );
  if (!ok) return;
  try {
    await api('/api/migrate/start', {
      method: 'POST',
      body: JSON.stringify(opts),
    });
    toast('Migration started!', 'success');
  } catch (err) {
    toast(err.message, 'error');
  }
});

$('#btn-retry-failed').addEventListener('click', async () => {
  try {
    await api('/api/migrate/retry-failed', { method: 'POST' });
    toast('Failed items queued for retry — click Start / Resume Migration.', 'info');
    await refreshStatus();
    await loadFailedMigrations();
  } catch (err) {
    toast(err.message, 'error');
  }
});

$('#btn-reset-ledger').addEventListener('click', async () => {
  const ok = await confirmDialog(
    'Reset Local Migration Ledger?',
    'This clears MailBridge’s local history of migrated message IDs. No emails in Gmail are touched, and duplicate detection will still skip emails already in Personal Gmail.',
    'Reset Ledger'
  );
  if (!ok) return;
  try {
    await api('/api/migrate/reset', { method: 'POST' });
    toast('Local ledger reset.', 'info');
    await refreshStatus();
  } catch (err) {
    toast(err.message, 'error');
  }
});

// ---- Dedupe Actions ----
$('#btn-dedupe-scan').addEventListener('click', async () => {
  try {
    await api('/api/dedupe/scan', {
      method: 'POST',
      body: JSON.stringify({
        matchMode: $('#dedupe-match-mode').value,
        includeSpamTrash: $('#dedupe-include-spam-trash').checked,
        reindexFirst: true,
      }),
    });
    toast('Scanning Personal Gmail for duplicates…', 'info');
  } catch (err) {
    toast(err.message, 'error');
  }
});

$('#dedupe-select-all').addEventListener('change', (e) => {
  const checked = e.target.checked;
  state.selectedGroupIds.clear();
  $$('.dedupe-row-check:not(:disabled)').forEach((cb) => {
    cb.checked = checked;
    if (checked) state.selectedGroupIds.add(Number(cb.dataset.id));
  });
  updateExecuteButtonLabel();
});

$('#dedupe-status-filter').addEventListener('change', loadDedupeGroups);
$('#dedupe-search').addEventListener('input', () => {
  clearTimeout(window.__searchTimer);
  window.__searchTimer = setTimeout(loadDedupeGroups, 200);
});

$('#btn-dedupe-execute').addEventListener('click', async () => {
  const selectedIds = Array.from(state.selectedGroupIds);
  const targetDesc =
    selectedIds.length > 0
      ? `${selectedIds.length} selected duplicate group(s)`
      : `all ${fmtNum(state.status?.dedupe?.pendingRemovals || 0)} duplicate email(s) across ${fmtNum(state.status?.dedupe?.pendingGroups || 0)} group(s)`;

  const ok = await confirmDialog(
    'Move Duplicates to Trash?',
    `For ${targetDesc}, MailBridge will keep 1 copy, merge any extra labels onto it, and move the extra copies to Gmail Trash (30-day recovery + instant Undo button).`,
    'Move to Trash'
  );
  if (!ok) return;

  try {
    await api('/api/dedupe/execute', {
      method: 'POST',
      body: JSON.stringify({
        mergeLabels: $('#dedupe-merge-labels').checked,
        groupIds: selectedIds.length > 0 ? selectedIds : null,
      }),
    });
    toast('Moving verified duplicates to Trash…', 'info');
  } catch (err) {
    toast(err.message, 'error');
  }
});

$('#btn-dedupe-undo').addEventListener('click', async () => {
  const ok = await confirmDialog(
    'Restore Trashed Duplicates?',
    'This moves all duplicates cleaned in the last run back out of Gmail Trash.',
    'Restore from Trash'
  );
  if (!ok) return;
  try {
    await api('/api/dedupe/undo', { method: 'POST', body: JSON.stringify({}) });
    toast('Restoring duplicates from Trash…', 'info');
  } catch (err) {
    toast(err.message, 'error');
  }
});

// ---- Job Cancel & Log Filter ----
$('#btn-cancel-job').addEventListener('click', async () => {
  try {
    await api('/api/job/cancel', { method: 'POST' });
    toast('Pausing task safely…', 'info');
  } catch (err) {
    toast(err.message, 'error');
  }
});

$('#log-filter').addEventListener('change', renderEvents);

// ---- Live SSE Connection ----
function connectSSE() {
  const es = new EventSource('/api/stream');
  es.addEventListener('job', (e) => {
    const job = JSON.parse(e.data);
    renderJobBanner(job);
    if (job.status !== 'running') {
      if (job.status === 'failed') {
        const errMsg = job.error || 'Task failed — check Activity Log for details.';
        showResultBanner('error', `${job.label} failed:`, errMsg);
        toast(errMsg, 'error');
      } else if (job.status === 'paused') {
        showResultBanner('warn', `${job.label} paused:`, 'Progress has been saved locally. You can resume anytime.');
      } else if (job.status === 'completed') {
        const msg = job.summary || `${job.label} completed.`;
        showResultBanner('success', `${job.label}:`, msg);
        toast(msg, 'success');
      }
      refreshStatus();
      loadDedupeGroups();
      loadFailedMigrations();
    }
  });
  es.addEventListener('log', (e) => {
    const ev = JSON.parse(e.data);
    state.events.unshift(ev);
    if (state.events.length > 300) state.events.pop();
    renderEvents();
  });
  es.addEventListener('state_changed', () => {
    refreshStatus();
    loadDedupeGroups();
    loadFailedMigrations();
  });
}

// ---- Query Param Toasts (after OAuth redirect) ----
function handleUrlFeedback() {
  const params = new URLSearchParams(window.location.search);
  const connected = params.get('connected');
  const authError = params.get('authError');
  if (connected) {
    toast(
      `Connected ${connected === 'source' ? 'Google Workspace (Source)' : 'Personal Gmail (Destination)'}!`,
      'success'
    );
    window.history.replaceState({}, '', '/');
  } else if (authError) {
    toast(`Google sign-in error: ${authError}`, 'error');
    window.history.replaceState({}, '', '/');
  }
}

// ---- Bootstrap ----
handleUrlFeedback();
connectSSE();
refreshStatus();
loadEvents();
loadDedupeGroups();
