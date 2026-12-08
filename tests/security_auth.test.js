const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'transitops-sec-test-'));
const tempDbPath = path.join(tempDir, 'test-transitops.sqlite');

process.env.NODE_ENV = 'test';
process.env.DB_DIALECT = 'sqlite';
process.env.SQLITE_DB_PATH = tempDbPath;
process.env.MANAGER_INVITE_CODE = 'TEST-MANAGER-CODE-2026';
process.env.ALLOW_OPEN_MANAGER_REGISTRATION = 'false';
process.env.DISABLE_ETHEREAL = 'true';
process.env.AUTH_RATE_LIMIT_MAX = '200';
delete process.env.JWT_SECRET;

const { app, initDb, sanitizeFilename, sanitizeCsvCell, isSafeStoredFilename } = require('../backend/server');
const { getDb, closeDb, createMysqlDbWrapper, getDbDialect, buildMysqlConfig } = require('../backend/db/adapter');

let server;
let baseUrl;
const uploadedTestFiles = [];

function decodeJwtPayload(token) {
  const parts = String(token).split('.');
  assert.equal(parts.length, 3, 'JWT must have 3 segments');
  return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
}

async function api(endpoint, { method = 'GET', token, body, headers = {} } = {}) {
  const reqHeaders = { ...headers };
  if (token) {
    reqHeaders.Authorization = `Bearer ${token}`;
  }
  let reqBody = body;
  if (body && typeof body === 'object' && !(body instanceof FormData)) {
    reqHeaders['Content-Type'] = 'application/json';
    reqBody = JSON.stringify(body);
  }
  const res = await fetch(`${baseUrl}${endpoint}`, {
    method,
    headers: reqHeaders,
    body: reqBody
  });
  const contentType = res.headers.get('content-type') || '';
  const text = await res.text();
  let data = null;
  if (contentType.includes('application/json')) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  } else {
    data = text;
  }
  return { status: res.status, headers: res.headers, data, text };
}

test.before(async () => {
  await initDb();
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });
});

test.after(async () => {
  const uploadDir = path.resolve(__dirname, '..', 'uploads');
  for (const fname of uploadedTestFiles) {
    const target = path.join(uploadDir, fname);
    if (fs.existsSync(target)) {
      fs.unlinkSync(target);
    }
  }
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
  await closeDb();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test('1. GET /api/health returns ok and helmet security headers are present', async () => {
  const res = await api('/api/health');
  assert.equal(res.status, 200);
  assert.equal(res.data.status, 'ok');
  assert.equal(res.data.dbDialect, 'sqlite');
  assert.equal(res.data.dbConnected, true);
  assert.ok(res.data.timestamp);

  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.ok(res.headers.get('content-security-policy'), 'Expected CSP header from helmet');
  assert.ok(res.headers.get('x-frame-options'), 'Expected X-Frame-Options header from helmet');

  const spaRes = await api('/dashboard');
  assert.equal(spaRes.status, 200);
  assert.ok(spaRes.text.includes('<title>TransitOps'));

  const api404 = await api('/api/does-not-exist');
  assert.equal(api404.status, 404);
  assert.equal(api404.data.error, 'API endpoint not found');
});

test('2. POST /api/register validates email, password strength, duplicate 409, and manager role gating', async () => {
  const invalidEmail = await api('/api/register', {
    method: 'POST',
    body: { name: 'Bad Email', email: 'not-an-email', password: 'StrongPassword1', role: 'Driver' }
  });
  assert.equal(invalidEmail.status, 400);

  const weakPass = await api('/api/register', {
    method: 'POST',
    body: { name: 'Weak Pass', email: 'weak@transitops.com', password: '123', role: 'Driver' }
  });
  assert.equal(weakPass.status, 400);

  const dupEmail = await api('/api/register', {
    method: 'POST',
    body: { name: 'Duplicate', email: 'manager@transitops.com', password: 'StrongPassword1', role: 'Driver' }
  });
  assert.equal(dupEmail.status, 409);

  const unauthManager = await api('/api/register', {
    method: 'POST',
    body: { name: 'Rogue Manager', email: 'rogue@transitops.com', password: 'StrongPassword1', role: 'Fleet Manager' }
  });
  assert.equal(unauthManager.status, 403);

  const validDriver = await api('/api/register', {
    method: 'POST',
    body: { name: 'New Driver', email: 'newdriver@transitops.com', password: 'StrongPassword1', role: 'Driver' }
  });
  assert.equal(validDriver.status, 201);
  assert.ok(validDriver.data.token);
  assert.equal(validDriver.data.user.role, 'Driver');

  const validManagerWithInvite = await api('/api/register', {
    method: 'POST',
    body: {
      name: 'Invited Manager',
      email: 'invitedmgr@transitops.com',
      password: 'StrongPassword1',
      role: 'Fleet Manager',
      invite_code: 'TEST-MANAGER-CODE-2026'
    }
  });
  assert.equal(validManagerWithInvite.status, 201);
  assert.equal(validManagerWithInvite.data.user.role, 'Fleet Manager');
});

test('3. POST /api/login issues JWT with jti and POST /api/logout revokes session (401 afterwards)', async () => {
  const loginRes = await api('/api/login', {
    method: 'POST',
    body: { email: 'manager@transitops.com', password: 'manager123' }
  });
  assert.equal(loginRes.status, 200);
  const token = loginRes.data.token;
  assert.ok(token);

  const payload = decodeJwtPayload(token);
  assert.ok(payload.jti, 'JWT payload must include jti claim');

  const meBefore = await api('/api/me', { token });
  assert.equal(meBefore.status, 200);
  assert.equal(meBefore.data.user.email, 'manager@transitops.com');

  const logoutRes = await api('/api/logout', { method: 'POST', token });
  assert.equal(logoutRes.status, 200);

  const meAfter = await api('/api/me', { token });
  assert.equal(meAfter.status, 401);

  const vehiclesAfter = await api('/api/vehicles', { token });
  assert.equal(vehiclesAfter.status, 401);
});

test('4. SQL injection attempt on /api/reports/overview?status=... is rejected with 400', async () => {
  const loginRes = await api('/api/login', {
    method: 'POST',
    body: { email: 'manager@transitops.com', password: 'manager123' }
  });
  const token = loginRes.data.token;

  const sqli = await api(`/api/reports/overview?status=${encodeURIComponent("' OR '1'='1")}`, { token });
  assert.equal(sqli.status, 400);
  assert.match(sqli.data.error, /Invalid vehicle status/i);

  const sqliDrop = await api(`/api/reports/overview?status=${encodeURIComponent("Available'; DROP TABLE vehicles;--")}`, { token });
  assert.equal(sqliDrop.status, 400);

  const valid = await api('/api/reports/overview?status=Available', { token });
  assert.equal(valid.status, 200);
  assert.ok(typeof valid.data.availableVehicles === 'number');
});

test('5. Path traversal blocked on vehicle documents download/delete, and upload/download requires auth + sanitized filename', async () => {
  const unauthList = await api('/api/vehicles/1/documents');
  assert.equal(unauthList.status, 401);

  const unauthDownload = await api('/api/vehicles/1/documents/vehicle-1-test.pdf/download');
  assert.equal(unauthDownload.status, 401);

  const mgrLogin = await api('/api/login', {
    method: 'POST',
    body: { email: 'manager@transitops.com', password: 'manager123' }
  });
  const mgrToken = mgrLogin.data.token;

  // Reject disallowed extension
  const badForm = new FormData();
  badForm.append('document', new Blob(['console.log(1)'], { type: 'application/javascript' }), 'evil.js');
  const badUpload = await api('/api/vehicles/1/documents', { method: 'POST', token: mgrToken, body: badForm });
  assert.equal(badUpload.status, 400);

  // Upload valid PDF with malicious characters in originalname
  const goodForm = new FormData();
  goodForm.append('document', new Blob(['%PDF-1.4\n%TransitOps Test'], { type: 'application/pdf' }), '../../<script>alert(1)</script>.pdf');
  const uploadRes = await api('/api/vehicles/1/documents', { method: 'POST', token: mgrToken, body: goodForm });
  assert.equal(uploadRes.status, 200);
  const storedFilename = uploadRes.data.filename;
  uploadedTestFiles.push(storedFilename);

  assert.ok(storedFilename.startsWith('vehicle-1-'), 'Stored filename must carry vehicle prefix');
  assert.ok(!storedFilename.includes('..') && !storedFilename.includes('/') && !storedFilename.includes('\\'));
  assert.ok(!storedFilename.includes('<') && !storedFilename.includes('>'));

  // Authenticated download works with nosniff header
  const downloadRes = await api(`/api/vehicles/1/documents/${encodeURIComponent(storedFilename)}/download`, { token: mgrToken });
  assert.equal(downloadRes.status, 200);
  assert.equal(downloadRes.headers.get('x-content-type-options'), 'nosniff');
  assert.ok(downloadRes.text.includes('%PDF-1.4'));

  // Cross-vehicle access blocked
  const crossVehicleDownload = await api(`/api/vehicles/2/documents/${encodeURIComponent(storedFilename)}/download`, { token: mgrToken });
  assert.equal(crossVehicleDownload.status, 400);

  // Path traversal attempts blocked on download & delete
  const traversalDownload = await api('/api/vehicles/1/documents/..%2F..%2Fpackage.json/download', { token: mgrToken });
  assert.equal(traversalDownload.status, 400);

  const traversalDelete = await api('/api/vehicles/1/documents/..%2F..%2Fpackage.json', { method: 'DELETE', token: mgrToken });
  assert.equal(traversalDelete.status, 400);

  const traversalRaw = await api('/api/vehicles/1/documents/../../package.json', { method: 'DELETE', token: mgrToken });
  assert.ok([400, 404].includes(traversalRaw.status));

  // Delete uploaded doc cleanly
  const deleteRes = await api(`/api/vehicles/1/documents/${encodeURIComponent(storedFilename)}`, { method: 'DELETE', token: mgrToken });
  assert.equal(deleteRes.status, 200);
});

test('6. RBAC 403 enforcement across trips, expenses, vehicle documents, and driver reminders', async () => {
  const loginAs = async (email, password) => {
    const res = await api('/api/login', { method: 'POST', body: { email, password } });
    assert.equal(res.status, 200);
    return res.data.token;
  };

  const mgrToken = await loginAs('manager@transitops.com', 'manager123');
  const driverToken = await loginAs('driver@transitops.com', 'driver123');
  const safetyToken = await loginAs('safety@transitops.com', 'safety123');
  const financeToken = await loginAs('finance@transitops.com', 'finance123');

  // Trip create: Safety Officer and Financial Analyst -> 403
  for (const tok of [safetyToken, financeToken]) {
    const res = await api('/api/trips', {
      method: 'POST',
      token: tok,
      body: { source: 'A', destination: 'B', vehicle_id: 1, driver_id: 1, cargo_weight: 100, planned_distance: 50, revenue: 100 }
    });
    assert.equal(res.status, 403);
  }

  // Trip dispatch / complete / cancel -> 403 for Driver, Safety Officer, Financial Analyst
  for (const tok of [driverToken, safetyToken, financeToken]) {
    assert.equal((await api('/api/trips/2/dispatch', { method: 'PUT', token: tok })).status, 403);
    assert.equal((await api('/api/trips/2/complete', { method: 'PUT', token: tok, body: { final_odometer: 50000 } })).status, 403);
    assert.equal((await api('/api/trips/2/cancel', { method: 'PUT', token: tok })).status, 403);
  }

  // Expenses -> 403 for Driver and Safety Officer
  for (const tok of [driverToken, safetyToken]) {
    const res = await api('/api/expenses', {
      method: 'POST',
      token: tok,
      body: { vehicle_id: 1, type: 'Tolls', cost: 25, date: '2026-07-01', description: 'Toll' }
    });
    assert.equal(res.status, 403);
  }

  // Document upload/delete -> 403 for Driver, Safety Officer, Financial Analyst
  for (const tok of [driverToken, safetyToken, financeToken]) {
    const form = new FormData();
    form.append('document', new Blob(['%PDF-1.4'], { type: 'application/pdf' }), 'test.pdf');
    assert.equal((await api('/api/vehicles/1/documents', { method: 'POST', token: tok, body: form })).status, 403);
    assert.equal((await api('/api/vehicles/1/documents/vehicle-1-fake.pdf', { method: 'DELETE', token: tok })).status, 403);
  }

  // Driver reminders -> 403 for Driver and Financial Analyst; 200 for Safety Officer & Fleet Manager
  for (const tok of [driverToken, financeToken]) {
    assert.equal((await api('/api/drivers/send-reminders', { method: 'POST', token: tok })).status, 403);
  }
  const safetyReminders = await api('/api/drivers/send-reminders', { method: 'POST', token: safetyToken });
  assert.equal(safetyReminders.status, 200);
  assert.equal(safetyReminders.data.deliveryMode, 'offline-preview');

  const mgrReminders = await api('/api/drivers/send-reminders', { method: 'POST', token: mgrToken });
  assert.equal(mgrReminders.status, 200);
});

test('7. Returns 404 (not 444) on missing vehicle and 400 on invalid :id parameters', async () => {
  const loginRes = await api('/api/login', {
    method: 'POST',
    body: { email: 'manager@transitops.com', password: 'manager123' }
  });
  const token = loginRes.data.token;

  const missingVeh = await api('/api/vehicles/999999', {
    method: 'PUT',
    token,
    body: { name_model: 'Ghost Van' }
  });
  assert.equal(missingVeh.status, 404);

  const invalidIds = [
    { method: 'PUT', url: '/api/vehicles/abc', body: { name_model: 'X' } },
    { method: 'DELETE', url: '/api/vehicles/0' },
    { method: 'GET', url: '/api/vehicles/abc/documents' },
    { method: 'PUT', url: '/api/drivers/xyz', body: { name: 'X' } },
    { method: 'PUT', url: '/api/trips/-1/dispatch' },
    { method: 'PUT', url: '/api/maintenance/notanumber/close', body: { cost: 10 } }
  ];

  for (const reqCase of invalidIds) {
    const res = await api(reqCase.url, { method: reqCase.method, token, body: reqCase.body });
    assert.equal(res.status, 400, `Expected 400 for ${reqCase.method} ${reqCase.url}, got ${res.status}`);
  }
});

test('8. Sanitized 500 errors never leak raw SQL or stack traces', async () => {
  const loginRes = await api('/api/login', {
    method: 'POST',
    body: { email: 'manager@transitops.com', password: 'manager123' }
  });
  const token = loginRes.data.token;

  const db = await getDb();
  await db.exec('ALTER TABLE expenses RENAME TO expenses_temp_broken;');
  try {
    const res = await api('/api/expenses', { token });
    assert.equal(res.status, 500);
    assert.deepEqual(res.data, { error: 'Internal server error' });
    assert.ok(!res.text.includes('SQLITE') && !res.text.includes('expenses_temp_broken') && !res.text.includes('at '));
  } finally {
    await db.exec('ALTER TABLE expenses_temp_broken RENAME TO expenses;');
  }
});

test('9. CSV formula injection characters (=, +, -, @) are escaped on /api/reports/export', async () => {
  assert.equal(sanitizeCsvCell('=CMD("calc")'), '"\'=CMD(""calc"")"');
  assert.equal(sanitizeCsvCell('+1+1'), '"\'+1+1"');
  assert.equal(sanitizeCsvCell('-2+3'), '"\'-2+3"');
  assert.equal(sanitizeCsvCell('@SUM(A1)'), '"\'@SUM(A1)"');

  const loginRes = await api('/api/login', {
    method: 'POST',
    body: { email: 'manager@transitops.com', password: 'manager123' }
  });
  const token = loginRes.data.token;

  const payloads = [
    { reg: 'CSV-EQ-1', model: '=1+1', type: 'Van' },
    { reg: '+PLUS-2', model: '@SUM(A1:A2)', type: '-Truck' }
  ];
  for (const p of payloads) {
    const createRes = await api('/api/vehicles', {
      method: 'POST',
      token,
      body: {
        registration_number: p.reg,
        name_model: p.model,
        type: p.type,
        max_load_capacity: 500,
        odometer: 100,
        acquisition_cost: 10000,
        region: 'West'
      }
    });
    assert.equal(createRes.status, 201);
  }

  const exportRes = await api('/api/reports/export', { token });
  assert.equal(exportRes.status, 200);
  assert.ok((exportRes.headers.get('content-type') || '').includes('text/csv'));
  assert.equal(exportRes.headers.get('x-content-type-options'), 'nosniff');
  assert.ok(exportRes.text.includes('"\'=1+1"'));
  assert.ok(exportRes.text.includes('"\'+PLUS-2"'));
  assert.ok(exportRes.text.includes('"\'@SUM(A1:A2)"'));
  assert.ok(exportRes.text.includes('"\'-Truck"'));
});

test('10. MySQL schema DDL validation and adapter withTransaction / lastID normalization', async () => {
  const schemaPath = path.resolve(__dirname, '..', 'backend', 'mysql', 'schema.sql');
  const ddl = fs.readFileSync(schemaPath, 'utf8');

  assert.match(ddl, /CREATE DATABASE IF NOT EXISTS transitops_db/i);
  assert.match(ddl, /USE transitops_db;/i);
  assert.ok(!/traveloop_db|safebank_db/i.test(ddl), 'Must remain strictly isolated to transitops_db');

  const expectedTables = [
    'users',
    'sessions',
    'password_reset_tokens',
    'vehicles',
    'drivers',
    'trips',
    'maintenance_logs',
    'fuel_logs',
    'expenses'
  ];
  for (const tbl of expectedTables) {
    assert.match(ddl, new RegExp(`CREATE TABLE IF NOT EXISTS ${tbl}\\b`, 'i'));
  }
  assert.match(ddl, /ENGINE=InnoDB/i);
  assert.match(ddl, /utf8mb4/i);
  assert.match(ddl, /INDEX idx_sessions_jti_revoked/i);
  assert.match(ddl, /FOREIGN KEY \(user_id\) REFERENCES users\(id\)/i);

  // Adapter unit tests for MySQL wrapper (lastID normalization & pinned connection transaction)
  const calls = [];
  const fakeConn = {
    async execute(sql, params) {
      calls.push({ op: 'execute', sql, params });
      if (sql.startsWith('INSERT')) {
        return [{ insertId: 77, affectedRows: 1 }];
      }
      return [[{ id: 77 }]];
    },
    async query(sql) {
      calls.push({ op: 'query', sql });
      return [[]];
    },
    async beginTransaction() {
      calls.push({ op: 'beginTransaction' });
    },
    async commit() {
      calls.push({ op: 'commit' });
    },
    async rollback() {
      calls.push({ op: 'rollback' });
    },
    release() {
      calls.push({ op: 'release' });
    }
  };
  const fakePool = {
    async getConnection() {
      calls.push({ op: 'getConnection' });
      return fakeConn;
    },
    async execute(sql, params) {
      calls.push({ op: 'poolExecute', sql, params });
      return [{ insertId: 99, affectedRows: 1 }];
    }
  };

  const wrapper = createMysqlDbWrapper(fakePool);
  const poolRun = await wrapper.run('INSERT INTO vehicles VALUES (?)', ['test']);
  assert.deepEqual(poolRun, { lastID: 99, changes: 1 });

  const txResult = await wrapper.withTransaction(async (tx) => {
    const r = await tx.run('INSERT INTO trips VALUES (?)', ['a']);
    assert.deepEqual(r, { lastID: 77, changes: 1 });
    return r.lastID;
  });
  assert.equal(txResult, 77);
  assert.deepEqual(
    calls.filter((c) => c.op !== 'poolExecute').map((c) => c.op),
    ['getConnection', 'beginTransaction', 'execute', 'commit', 'release']
  );

  // Rollback & release on error
  calls.length = 0;
  await assert.rejects(
    wrapper.withTransaction(async (tx) => {
      await tx.run('UPDATE vehicles SET status = ?', ['In Shop']);
      throw new Error('forced rollback');
    }),
    /forced rollback/
  );
  assert.deepEqual(
    calls.map((c) => c.op),
    ['getConnection', 'beginTransaction', 'execute', 'rollback', 'release']
  );

  assert.equal(getDbDialect(), 'sqlite');
  const mysqlCfg = buildMysqlConfig();
  assert.equal(mysqlCfg.database, 'transitops_db');
});

test('11. Static security checks: escapeHtml usage, no hardcoded JWT_SECRET, logout sync, assets & RBAC table', () => {
  const appJs = fs.readFileSync(path.resolve(__dirname, '..', 'frontend', 'app.js'), 'utf8');
  const serverJs = fs.readFileSync(path.resolve(__dirname, '..', 'backend', 'server.js'), 'utf8');
  const indexHtml = fs.readFileSync(path.resolve(__dirname, '..', 'frontend', 'index.html'), 'utf8');

  assert.match(appJs, /function escapeHtml\(/);
  const escapeMatches = appJs.match(/escapeHtml\(/g) || [];
  assert.ok(escapeMatches.length >= 20, `Expected broad escapeHtml usage, found ${escapeMatches.length}`);
  assert.ok(!/onclick="/i.test(appJs), 'Inline onclick attributes must not be interpolated in frontend/app.js');
  assert.match(appJs, /\$\{API_BASE\}\/logout/);

  assert.ok(!/JWT_SECRET\s*=\s*['"]transitops-secret-key-2026-super-secure['"]/.test(serverJs));
  assert.ok(!serverJs.includes("app.get('*'"));

  assert.match(indexHtml, /assets\/settings\.png/);
  assert.ok(fs.existsSync(path.resolve(__dirname, '..', 'frontend', 'assets', 'settings.png')));
  assert.match(indexHtml, /<td>Driver<\/td>/);
  assert.ok(!indexHtml.includes('<td>Dispatcher</td>'));

  // Helper unit sanity
  assert.equal(sanitizeFilename('../../etc/passwd'), 'passwd');
  assert.equal(isSafeStoredFilename('vehicle-1-123-abc-doc.pdf', '1'), true);
  assert.equal(isSafeStoredFilename('../vehicle-1-123-abc-doc.pdf', '1'), false);

  assert.match(indexHtml, /id="auth-card-forgot"/);
  assert.match(indexHtml, /id="link-to-forgot"/);
  assert.match(appJs, /\$\{API_BASE\}\/forgot-password/);
  assert.match(appJs, /\$\{API_BASE\}\/reset-password/);
});

test('12. Forgot & Reset Password flow: non-enumeration, token validation, reuse/expiry 400, password change & JWT revocation', async () => {
  const regRes = await api('/api/register', {
    method: 'POST',
    body: {
      name: 'Reset User',
      email: 'resetuser@transitops.com',
      password: 'OldPassword123',
      role: 'Driver'
    }
  });
  assert.equal(regRes.status, 201);
  const existingJwt = regRes.data.token;
  assert.ok(existingJwt);

  const meBefore = await api('/api/me', { token: existingJwt });
  assert.equal(meBefore.status, 200);

  // Invalid email format rejected
  const badEmailRes = await api('/api/forgot-password', {
    method: 'POST',
    body: { email: 'not-valid-email' }
  });
  assert.equal(badEmailRes.status, 400);

  // Unknown email returns generic 200 without devResetToken (prevents enumeration)
  const unknownRes = await api('/api/forgot-password', {
    method: 'POST',
    body: { email: 'nobody-exists@transitops.com' }
  });
  assert.equal(unknownRes.status, 200);
  assert.equal(unknownRes.data.devResetToken, undefined);

  // Production mode suppresses devResetToken even for existing users
  const prevEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  let prodRes;
  try {
    prodRes = await api('/api/forgot-password', {
      method: 'POST',
      body: { email: 'resetuser@transitops.com' }
    });
  } finally {
    process.env.NODE_ENV = prevEnv;
  }
  assert.equal(prodRes.status, 200);
  assert.equal(prodRes.data.message, unknownRes.data.message);
  assert.equal(prodRes.data.devResetToken, undefined);

  // Non-production returns identical generic message + 48-char hex devResetToken
  const forgotRes = await api('/api/forgot-password', {
    method: 'POST',
    body: { email: 'resetuser@transitops.com' }
  });
  assert.equal(forgotRes.status, 200);
  assert.equal(forgotRes.data.message, unknownRes.data.message);
  assert.match(forgotRes.data.devResetToken, /^[a-f0-9]{48}$/);
  const resetToken = forgotRes.data.devResetToken;

  // Invalid token rejected with 400
  const invalidTokenRes = await api('/api/reset-password', {
    method: 'POST',
    body: { token: 'f'.repeat(48), newPassword: 'NewPassword456' }
  });
  assert.equal(invalidTokenRes.status, 400);

  // Weak password rejected with 400 without consuming valid token
  const weakPwdRes = await api('/api/reset-password', {
    method: 'POST',
    body: { token: resetToken, newPassword: '123' }
  });
  assert.equal(weakPwdRes.status, 400);

  // Valid reset succeeds
  const resetRes = await api('/api/reset-password', {
    method: 'POST',
    body: { token: resetToken, newPassword: 'NewPassword456' }
  });
  assert.equal(resetRes.status, 200);

  // Reused token rejected with 400
  const reuseRes = await api('/api/reset-password', {
    method: 'POST',
    body: { token: resetToken, newPassword: 'AnotherPassword789' }
  });
  assert.equal(reuseRes.status, 400);

  // Existing JWT session must be revoked (401)
  const meAfter = await api('/api/me', { token: existingJwt });
  assert.equal(meAfter.status, 401);

  // Old password must be rejected (401)
  const oldLoginRes = await api('/api/login', {
    method: 'POST',
    body: { email: 'resetuser@transitops.com', password: 'OldPassword123' }
  });
  assert.equal(oldLoginRes.status, 401);

  // New password succeeds and issues working JWT
  const newLoginRes = await api('/api/login', {
    method: 'POST',
    body: { email: 'resetuser@transitops.com', password: 'NewPassword456' }
  });
  assert.equal(newLoginRes.status, 200);
  assert.ok(newLoginRes.data.token);
  const meNew = await api('/api/me', { token: newLoginRes.data.token });
  assert.equal(meNew.status, 200);

  // Expired token rejected with 400
  const forgotRes2 = await api('/api/forgot-password', {
    method: 'POST',
    body: { email: 'resetuser@transitops.com' }
  });
  assert.equal(forgotRes2.status, 200);
  const expiredToken = forgotRes2.data.devResetToken;
  const db = await getDb();
  await db.run(
    "UPDATE password_reset_tokens SET expires_at = '2000-01-01 00:00:00' WHERE user_id = (SELECT id FROM users WHERE email = ?)",
    ['resetuser@transitops.com']
  );
  const expiredRes = await api('/api/reset-password', {
    method: 'POST',
    body: { token: expiredToken, newPassword: 'NewPassword789' }
  });
  assert.equal(expiredRes.status, 400);
});
