import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createApp } from '../src/server.js';

test('Express server boots, serves UI assets, validates credentials, and exposes status & CSV export', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mailbridge-test-'));
  const { app, db } = await createApp({ dataDir: tmpDir, port: 0 });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });

  try {
    const { port } = server.address();
    const base = `http://127.0.0.1:${port}`;

    // 1. Serves UI
    const htmlRes = await fetch(`${base}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.ok(html.includes('MailBridge'));
    assert.ok(html.includes('Deduplicate Destination'));

    // 2. Initial status
    const stRes = await fetch(`${base}/api/status`);
    assert.equal(stRes.status, 200);
    const st = await stRes.json();
    assert.equal(st.auth.hasCredentials, false);
    assert.equal(st.auth.source.connected, false);
    assert.equal(st.auth.dest.connected, false);

    // 3. Rejects malformed credentials
    const badRes = await fetch(`${base}/api/credentials`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ credentials: { hello: 'world' } }),
    });
    assert.equal(badRes.status, 400);

    // 4. Accepts valid Google Web OAuth credentials JSON
    const goodRes = await fetch(`${base}/api/credentials`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        credentials: {
          web: {
            client_id: '12345.apps.googleusercontent.com',
            client_secret: 'secret-value',
            project_id: 'my-test-project',
          },
        },
      }),
    });
    assert.equal(goodRes.status, 200);
    const good = await goodRes.json();
    assert.equal(good.ok, true);
    assert.equal(good.projectId, 'my-test-project');

    // 5. Status now shows credentials configured
    const st2 = await (await fetch(`${base}/api/status`)).json();
    assert.equal(st2.auth.hasCredentials, true);
    assert.equal(st2.auth.credentialsProjectId, 'my-test-project');

    // 6. CSV export endpoint works
    const csvRes = await fetch(`${base}/api/migrate/export.csv`);
    assert.equal(csvRes.status, 200);
    const csv = await csvRes.text();
    assert.ok(csv.startsWith('source_id,dest_id,status,subject'));
  } finally {
    server.close();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
