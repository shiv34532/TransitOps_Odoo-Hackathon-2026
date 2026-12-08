const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
require('dotenv').config();

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const multer = require('multer');
const nodemailer = require('nodemailer');

const { getDb, withTransaction, getDbDialect, initDb } = require('./database');
const TripService = require('./services/tripService');

const NODE_ENV = process.env.NODE_ENV || 'development';
const PORT = Number(process.env.PORT || 3000);

const PLACEHOLDER_SECRETS = new Set([
  'transitops-secret-key-2026-super-secure',
  'replace-with-at-least-32-character-random-secret',
  'change-me',
  'secret',
  'jwt_secret'
]);

function resolveJwtSecret() {
  const envSecret = (process.env.JWT_SECRET || '').trim();
  if (NODE_ENV === 'production') {
    if (!envSecret || envSecret.length < 32 || PLACEHOLDER_SECRETS.has(envSecret.toLowerCase())) {
      throw new Error('FATAL: JWT_SECRET must be set to a strong >= 32 character secret in production.');
    }
    return envSecret;
  }
  if (envSecret && !PLACEHOLDER_SECRETS.has(envSecret.toLowerCase())) {
    return envSecret;
  }
  return crypto.randomBytes(32).toString('hex');
}

const JWT_SECRET = resolveJwtSecret();

// ---------------- FILE UPLOAD CONFIG (HARDENED) ----------------

const isServerlessRuntime = Boolean(
  process.env.NETLIFY || process.env.AWS_LAMBDA_FUNCTION_NAME || process.env.VERCEL
);
const uploadDir = isServerlessRuntime
  ? path.join(os.tmpdir(), 'transitops-uploads')
  : path.resolve(__dirname, '../uploads');
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });

const ALLOWED_DOC_EXTS = new Set(['.pdf', '.jpg', '.jpeg', '.png', '.doc', '.docx']);
const ALLOWED_DOC_MIMES = new Set([
  'application/pdf',
  'image/jpeg',
  'image/png',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
]);

function sanitizeFilename(rawName) {
  const base = path.basename(String(rawName || 'document'));
  const cleaned = base.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/\.{2,}/g, '_');
  return cleaned.slice(0, 120) || 'document';
}

function isSafeStoredFilename(filename, vehicleId) {
  if (typeof filename !== 'string') return false;
  if (!/^[a-zA-Z0-9._-]+$/.test(filename)) return false;
  if (filename.includes('..') || filename.includes('/') || filename.includes('\\')) return false;
  if (!filename.startsWith(`vehicle-${vehicleId}-`)) return false;
  const resolved = path.resolve(uploadDir, filename);
  return resolved.startsWith(uploadDir + path.sep);
}

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, uploadDir),
  filename: (req, file, cb) => {
    const unique = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
    const safeOrig = sanitizeFilename(file.originalname);
    cb(null, `vehicle-${req.params.id}-${unique}-${safeOrig}`);
  }
});

const upload = multer({
  storage,
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(String(file.originalname || '')).toLowerCase();
    if (!ALLOWED_DOC_EXTS.has(ext) || !ALLOWED_DOC_MIMES.has(file.mimetype)) {
      const err = new Error('Unsupported file type. Allowed: PDF, JPG, PNG, DOC, DOCX.');
      err.code = 'INVALID_FILE_TYPE';
      return cb(err);
    }
    return cb(null, true);
  }
});

// ---------------- EXPRESS APP & SECURITY MIDDLEWARE ----------------

const app = express();
app.set('trust proxy', 1);

app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", 'https://cdn.jsdelivr.net', 'https://cdnjs.cloudflare.com'],
      styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com', 'https://unpkg.com'],
      fontSrc: ["'self'", 'https://fonts.gstatic.com', 'https://unpkg.com'],
      imgSrc: ["'self'", 'data:', 'blob:'],
      connectSrc: ["'self'"],
      frameAncestors: ["'none'"],
      objectSrc: ["'none'"]
    }
  },
  crossOriginEmbedderPolicy: false
}));

const allowedOrigins = (process.env.CORS_ORIGIN || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

app.use(cors({
  origin(origin, callback) {
    if (!origin) return callback(null, true);
    if (allowedOrigins.length === 0) {
      if (NODE_ENV !== 'production' && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) {
        return callback(null, true);
      }
      const err = new Error('Not allowed by CORS');
      err.status = 403;
      return callback(err);
    }
    if (allowedOrigins.includes(origin)) {
      return callback(null, true);
    }
    const err = new Error('Not allowed by CORS');
    err.status = 403;
    return callback(err);
  },
  credentials: true
}));

app.use(express.json({ limit: '1mb' }));

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: Number(process.env.AUTH_RATE_LIMIT_MAX || 60),
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many authentication attempts, please try again later.' }
});

// Serve static frontend files
app.use(express.static(path.join(__dirname, '../frontend')));

// ---------------- UTILITY HELPERS ----------------

function handleServerError(res, err, context) {
  console.error(`[${context}]`, err);
  return res.status(500).json({ error: 'Internal server error' });
}

function validatePositiveIntParam(paramName = 'id') {
  return (req, res, next) => {
    const raw = req.params[paramName];
    if (!/^\d+$/.test(String(raw || ''))) {
      return res.status(400).json({ error: `Invalid ${paramName} parameter` });
    }
    const num = Number(raw);
    if (!Number.isSafeInteger(num) || num <= 0) {
      return res.status(400).json({ error: `Invalid ${paramName} parameter` });
    }
    req.params[paramName] = String(num);
    next();
  };
}

function toSqlDateTime(date = new Date()) {
  return date.toISOString().slice(0, 19).replace('T', ' ');
}

function parseSqlDateTimeUtc(value) {
  if (!value) return new Date(NaN);
  const str = String(value);
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(str)) {
    return new Date(`${str.replace(' ', 'T')}Z`);
  }
  return new Date(str);
}

function sanitizeCsvCell(val) {
  let str = val === null || val === undefined ? '' : String(val);
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  return `"${str.replace(/"/g, '""')}"`;
}

function isValidEmail(email) {
  return typeof email === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function isStrongPassword(password) {
  return typeof password === 'string' && password.length >= 8;
}

function hashResetToken(rawToken) {
  return crypto.createHash('sha256').update(String(rawToken)).digest('hex');
}

// ---------------- AUTHENTICATION & RBAC MIDDLEWARE ----------------

async function verifySessionToken(token) {
  const decoded = jwt.verify(token, JWT_SECRET);
  if (!decoded || !decoded.jti) {
    const err = new Error('Invalid session token');
    err.status = 401;
    throw err;
  }
  const db = await getDb();
  const session = await db.get(
    'SELECT id, user_id, revoked, expires_at FROM sessions WHERE token_jti = ?',
    [decoded.jti]
  );
  if (!session || Number(session.revoked) === 1) {
    const err = new Error('Session revoked or invalid');
    err.status = 401;
    throw err;
  }
  const expDate = parseSqlDateTimeUtc(session.expires_at);
  if (Number.isNaN(expDate.getTime()) || expDate.getTime() <= Date.now()) {
    const err = new Error('Session expired');
    err.status = 401;
    throw err;
  }
  return decoded;
}

async function authenticateToken(req, res, next) {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];

  if (!token) {
    return res.status(401).json({ error: 'Access token required' });
  }

  try {
    req.user = await verifySessionToken(token);
    return next();
  } catch (err) {
    if (err.status === 401) {
      return res.status(401).json({ error: err.message });
    }
    if (err.name === 'JsonWebTokenError' || err.name === 'TokenExpiredError' || err.name === 'NotBeforeError') {
      return res.status(403).json({ error: 'Invalid or expired token' });
    }
    return handleServerError(res, err, 'authenticateToken');
  }
}

function authorizeRoles(...allowedRoles) {
  return (req, res, next) => {
    if (!req.user || !allowedRoles.includes(req.user.role)) {
      return res.status(403).json({ error: `Forbidden: Access restricted to [${allowedRoles.join(', ')}]` });
    }
    next();
  };
}

async function issueSessionToken(db, user) {
  const jti = crypto.randomUUID();
  const expiresAt = toSqlDateTime(new Date(Date.now() + 12 * 60 * 60 * 1000));
  await db.run(
    'INSERT INTO sessions (user_id, token_jti, expires_at, revoked) VALUES (?, ?, ?, 0)',
    [user.id, jti, expiresAt]
  );
  return jwt.sign(
    { id: user.id, email: user.email, name: user.name, role: user.role, jti },
    JWT_SECRET,
    { expiresIn: '12h' }
  );
}

// ---------------- HEALTH CHECK ----------------

app.get('/api/health', async (req, res) => {
  const dbDialect = getDbDialect();
  const timestamp = new Date().toISOString();
  try {
    await Promise.race([
      (async () => {
        const db = await getDb();
        await db.get('SELECT 1 AS ok');
      })(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('DB health check timeout')), 3000)),
    ]);
    return res.json({ status: 'ok', dbDialect, dbConnected: true, timestamp });
  } catch (err) {
    console.error('[GET /api/health]', err?.message || err);
    return res.status(200).json({ status: 'degraded', dbDialect, dbConnected: false, timestamp });
  }
});

// ---------------- AUTH ROUTES ----------------

app.post('/api/login', authLimiter, async (req, res) => {
  const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  const password = typeof req.body?.password === 'string' ? req.body.password : '';

  if (!email || !password) {
    return res.status(400).json({ error: 'Email and password are required' });
  }

  try {
    const db = await getDb();
    const user = await db.get('SELECT * FROM users WHERE LOWER(email) = ?', [email]);

    if (!user || !bcrypt.compareSync(password, user.password_hash)) {
      return res.status(401).json({ error: 'Invalid email or password' });
    }

    const safeUser = { id: user.id, email: user.email, name: user.name, role: user.role };
    const token = await issueSessionToken(db, safeUser);

    return res.json({ token, user: safeUser });
  } catch (error) {
    return handleServerError(res, error, 'POST /api/login');
  }
});

app.post('/api/register', authLimiter, async (req, res) => {
  const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
  const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  const role = typeof req.body?.role === 'string' ? req.body.role.trim() : '';
  const inviteCode = typeof req.body?.invite_code === 'string' ? req.body.invite_code.trim() : '';

  if (!name || !email || !password || !role) {
    return res.status(400).json({ error: 'All fields (name, email, password, role) are required' });
  }

  if (!isValidEmail(email)) {
    return res.status(400).json({ error: 'Invalid email format' });
  }

  if (!isStrongPassword(password)) {
    return res.status(400).json({ error: 'Password must be at least 8 characters long' });
  }

  const validRoles = ['Fleet Manager', 'Safety Officer', 'Driver', 'Financial Analyst'];
  if (!validRoles.includes(role)) {
    return res.status(400).json({ error: 'Invalid role selection' });
  }

  // Govern privileged Fleet Manager registration
  if (role === 'Fleet Manager') {
    const allowOpen = process.env.ALLOW_OPEN_MANAGER_REGISTRATION === 'true';
    const configuredInvite = (process.env.MANAGER_INVITE_CODE || '').trim();
    const inviteMatches = Boolean(configuredInvite && inviteCode && inviteCode === configuredInvite);

    let callerIsManager = false;
    const authHeader = req.headers['authorization'];
    const bearer = authHeader && authHeader.split(' ')[1];
    if (bearer) {
      try {
        const caller = await verifySessionToken(bearer);
        if (caller && caller.role === 'Fleet Manager') {
          callerIsManager = true;
        }
      } catch {
        callerIsManager = false;
      }
    }

    if (!allowOpen && !inviteMatches && !callerIsManager) {
      return res.status(403).json({
        error: 'Fleet Manager registration requires manager authorization or a valid invite code'
      });
    }
  }

  try {
    const db = await getDb();
    const existing = await db.get('SELECT id FROM users WHERE LOWER(email) = ?', [email]);
    if (existing) {
      return res.status(409).json({ error: 'User with this email already exists' });
    }

    const passwordHash = bcrypt.hashSync(password, 10);
    const result = await db.run(
      'INSERT INTO users (name, email, role, password_hash) VALUES (?, ?, ?, ?)',
      [name, email, role, passwordHash]
    );

    const newUser = { id: result.lastID, name, email, role };
    const token = await issueSessionToken(db, newUser);

    return res.status(201).json({ token, user: newUser });
  } catch (error) {
    return handleServerError(res, error, 'POST /api/register');
  }
});

app.post('/api/logout', authenticateToken, async (req, res) => {
  try {
    const db = await getDb();
    await db.run('UPDATE sessions SET revoked = 1 WHERE token_jti = ?', [req.user.jti]);
    return res.json({ message: 'Logged out successfully' });
  } catch (error) {
    return handleServerError(res, error, 'POST /api/logout');
  }
});

app.post('/api/forgot-password', authLimiter, async (req, res) => {
  const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';

  if (!isValidEmail(email)) {
    return res.status(400).json({ error: 'Invalid email format' });
  }

  const genericMessage = 'If an account with that email exists, a password reset token has been generated.';

  try {
    const db = await getDb();
    const user = await db.get('SELECT id, email FROM users WHERE LOWER(email) = ?', [email]);

    if (!user) {
      return res.status(200).json({ message: genericMessage });
    }

    const rawToken = crypto.randomBytes(24).toString('hex');
    const tokenHash = hashResetToken(rawToken);
    const expiresAt = toSqlDateTime(new Date(Date.now() + 15 * 60 * 1000));

    await withTransaction(async (tx) => {
      await tx.run('UPDATE password_reset_tokens SET used = 1 WHERE user_id = ? AND used = 0', [user.id]);
      await tx.run(
        'INSERT INTO password_reset_tokens (user_id, token_hash, expires_at, used) VALUES (?, ?, ?, 0)',
        [user.id, tokenHash, expiresAt]
      );
    });

    const responsePayload = { message: genericMessage };
    if (process.env.NODE_ENV !== 'production') {
      responsePayload.devResetToken = rawToken;
    }

    return res.status(200).json(responsePayload);
  } catch (error) {
    return handleServerError(res, error, 'POST /api/forgot-password');
  }
});

app.post('/api/reset-password', authLimiter, async (req, res) => {
  const token = typeof req.body?.token === 'string' ? req.body.token.trim() : '';
  const newPassword = typeof req.body?.newPassword === 'string' ? req.body.newPassword : '';

  if (!token) {
    return res.status(400).json({ error: 'Reset token is required' });
  }

  if (!isStrongPassword(newPassword)) {
    return res.status(400).json({ error: 'Password must be at least 8 characters long' });
  }

  const tokenHash = hashResetToken(token);

  try {
    const outcome = await withTransaction(async (tx) => {
      const record = await tx.get(
        'SELECT id, user_id, expires_at, used FROM password_reset_tokens WHERE token_hash = ?',
        [tokenHash]
      );

      if (!record || Number(record.used) === 1) {
        return { ok: false };
      }

      const expDate = parseSqlDateTimeUtc(record.expires_at);
      if (Number.isNaN(expDate.getTime()) || expDate.getTime() <= Date.now()) {
        return { ok: false };
      }

      const markUsed = await tx.run(
        'UPDATE password_reset_tokens SET used = 1 WHERE id = ? AND used = 0',
        [record.id]
      );
      if (markUsed.changes !== 1) {
        return { ok: false };
      }

      const passwordHash = bcrypt.hashSync(newPassword, 10);
      await tx.run('UPDATE users SET password_hash = ? WHERE id = ?', [passwordHash, record.user_id]);
      await tx.run('UPDATE sessions SET revoked = 1 WHERE user_id = ? AND revoked = 0', [record.user_id]);
      await tx.run('UPDATE password_reset_tokens SET used = 1 WHERE user_id = ? AND used = 0', [record.user_id]);

      return { ok: true };
    });

    if (!outcome.ok) {
      return res.status(400).json({ error: 'Invalid or expired reset token' });
    }

    return res.status(200).json({
      message: 'Password has been reset successfully. Please log in with your new password.'
    });
  } catch (error) {
    return handleServerError(res, error, 'POST /api/reset-password');
  }
});

app.get('/api/me', authenticateToken, (req, res) => {
  res.json({ user: req.user });
});

// ---------------- VEHICLE ROUTES ----------------

const VALID_VEHICLE_STATUSES = ['Available', 'On Trip', 'In Shop', 'Retired'];

app.get('/api/vehicles', authenticateToken, async (req, res) => {
  const { type, status, region } = req.query;
  let query = 'SELECT * FROM vehicles WHERE 1=1';
  const params = [];

  if (type) {
    query += ' AND type = ?';
    params.push(type);
  }
  if (status) {
    if (!VALID_VEHICLE_STATUSES.includes(status)) {
      return res.status(400).json({ error: 'Invalid vehicle status filter' });
    }
    query += ' AND status = ?';
    params.push(status);
  }
  if (region) {
    query += ' AND region = ?';
    params.push(region);
  }

  try {
    const db = await getDb();
    const vehicles = await db.all(query, params);
    return res.json(vehicles);
  } catch (error) {
    return handleServerError(res, error, 'GET /api/vehicles');
  }
});

app.post('/api/vehicles', authenticateToken, authorizeRoles('Fleet Manager'), async (req, res) => {
  const { registration_number, name_model, type, max_load_capacity, odometer, acquisition_cost, region } = req.body;

  if (!registration_number || !name_model || !type || max_load_capacity === undefined || !region) {
    return res.status(400).json({ error: 'Missing required vehicle fields' });
  }

  try {
    const db = await getDb();
    const existing = await db.get('SELECT id FROM vehicles WHERE registration_number = ?', [registration_number]);
    if (existing) {
      return res.status(400).json({ error: 'Vehicle with this registration number already exists.' });
    }

    const result = await db.run(
      `INSERT INTO vehicles (registration_number, name_model, type, max_load_capacity, odometer, acquisition_cost, region, status) 
       VALUES (?, ?, ?, ?, ?, ?, ?, 'Available')`,
      [registration_number, name_model, type, max_load_capacity, odometer || 0, acquisition_cost || 0, region]
    );

    const newVehicle = await db.get('SELECT * FROM vehicles WHERE id = ?', [result.lastID]);
    return res.status(201).json(newVehicle);
  } catch (error) {
    return handleServerError(res, error, 'POST /api/vehicles');
  }
});

app.put('/api/vehicles/:id', authenticateToken, authorizeRoles('Fleet Manager'), validatePositiveIntParam('id'), async (req, res) => {
  const { id } = req.params;
  const { registration_number, name_model, type, max_load_capacity, odometer, acquisition_cost, region, status } = req.body;

  if (status && !VALID_VEHICLE_STATUSES.includes(status)) {
    return res.status(400).json({ error: 'Invalid vehicle status' });
  }

  try {
    const db = await getDb();
    const vehicle = await db.get('SELECT * FROM vehicles WHERE id = ?', [id]);
    if (!vehicle) {
      return res.status(404).json({ error: 'Vehicle not found' });
    }

    if (registration_number && registration_number !== vehicle.registration_number) {
      const existing = await db.get('SELECT id FROM vehicles WHERE registration_number = ?', [registration_number]);
      if (existing) {
        return res.status(400).json({ error: 'Registration number is already in use by another vehicle.' });
      }
    }

    await db.run(
      `UPDATE vehicles SET registration_number = ?, name_model = ?, type = ?, max_load_capacity = ?, 
       odometer = ?, acquisition_cost = ?, region = ?, status = ? WHERE id = ?`,
      [
        registration_number || vehicle.registration_number,
        name_model || vehicle.name_model,
        type || vehicle.type,
        max_load_capacity !== undefined ? max_load_capacity : vehicle.max_load_capacity,
        odometer !== undefined ? odometer : vehicle.odometer,
        acquisition_cost !== undefined ? acquisition_cost : vehicle.acquisition_cost,
        region || vehicle.region,
        status || vehicle.status,
        id
      ]
    );

    const updated = await db.get('SELECT * FROM vehicles WHERE id = ?', [id]);
    return res.json(updated);
  } catch (error) {
    return handleServerError(res, error, 'PUT /api/vehicles/:id');
  }
});

app.delete('/api/vehicles/:id', authenticateToken, authorizeRoles('Fleet Manager'), validatePositiveIntParam('id'), async (req, res) => {
  const { id } = req.params;
  try {
    const db = await getDb();
    const vehicle = await db.get('SELECT id FROM vehicles WHERE id = ?', [id]);
    if (!vehicle) {
      return res.status(404).json({ error: 'Vehicle not found' });
    }

    const activeTrip = await db.get("SELECT id FROM trips WHERE vehicle_id = ? AND status IN ('Draft', 'Dispatched')", [id]);
    if (activeTrip) {
      return res.status(400).json({ error: 'Cannot delete vehicle. It is currently assigned to an active or pending trip.' });
    }

    await db.run('DELETE FROM vehicles WHERE id = ?', [id]);
    return res.json({ message: 'Vehicle deleted successfully' });
  } catch (error) {
    return handleServerError(res, error, 'DELETE /api/vehicles/:id');
  }
});

// ---------------- DRIVER ROUTES ----------------

const VALID_DRIVER_STATUSES = ['Available', 'On Trip', 'Off Duty', 'Suspended'];

app.get('/api/drivers', authenticateToken, async (req, res) => {
  try {
    const db = await getDb();
    const drivers = await db.all('SELECT * FROM drivers');
    return res.json(drivers);
  } catch (error) {
    return handleServerError(res, error, 'GET /api/drivers');
  }
});

app.post('/api/drivers', authenticateToken, authorizeRoles('Safety Officer', 'Fleet Manager'), async (req, res) => {
  const { name, license_number, license_category, license_expiry_date, contact_number, safety_score } = req.body;

  if (!name || !license_number || !license_category || !license_expiry_date || !contact_number) {
    return res.status(400).json({ error: 'Missing required driver fields' });
  }

  try {
    const db = await getDb();
    const existing = await db.get('SELECT id FROM drivers WHERE license_number = ?', [license_number]);
    if (existing) {
      return res.status(400).json({ error: 'Driver with this license number already exists.' });
    }

    const result = await db.run(
      `INSERT INTO drivers (name, license_number, license_category, license_expiry_date, contact_number, safety_score, status) 
       VALUES (?, ?, ?, ?, ?, ?, 'Available')`,
      [name, license_number, license_category, license_expiry_date, contact_number, safety_score !== undefined ? safety_score : 100]
    );

    const newDriver = await db.get('SELECT * FROM drivers WHERE id = ?', [result.lastID]);
    return res.status(201).json(newDriver);
  } catch (error) {
    return handleServerError(res, error, 'POST /api/drivers');
  }
});

app.put('/api/drivers/:id', authenticateToken, authorizeRoles('Safety Officer', 'Fleet Manager'), validatePositiveIntParam('id'), async (req, res) => {
  const { id } = req.params;
  const { name, license_number, license_category, license_expiry_date, contact_number, safety_score, status } = req.body;

  if (status && !VALID_DRIVER_STATUSES.includes(status)) {
    return res.status(400).json({ error: 'Invalid driver status' });
  }

  try {
    const db = await getDb();
    const driver = await db.get('SELECT * FROM drivers WHERE id = ?', [id]);
    if (!driver) {
      return res.status(404).json({ error: 'Driver not found' });
    }

    if (license_number && license_number !== driver.license_number) {
      const existing = await db.get('SELECT id FROM drivers WHERE license_number = ?', [license_number]);
      if (existing) {
        return res.status(400).json({ error: 'License number already in use by another driver.' });
      }
    }

    await db.run(
      `UPDATE drivers SET name = ?, license_number = ?, license_category = ?, license_expiry_date = ?, 
       contact_number = ?, safety_score = ?, status = ? WHERE id = ?`,
      [
        name || driver.name,
        license_number || driver.license_number,
        license_category || driver.license_category,
        license_expiry_date || driver.license_expiry_date,
        contact_number || driver.contact_number,
        safety_score !== undefined ? safety_score : driver.safety_score,
        status || driver.status,
        id
      ]
    );

    const updated = await db.get('SELECT * FROM drivers WHERE id = ?', [id]);
    return res.json(updated);
  } catch (error) {
    return handleServerError(res, error, 'PUT /api/drivers/:id');
  }
});

app.delete('/api/drivers/:id', authenticateToken, authorizeRoles('Safety Officer', 'Fleet Manager'), validatePositiveIntParam('id'), async (req, res) => {
  const { id } = req.params;
  try {
    const db = await getDb();
    const driver = await db.get('SELECT id FROM drivers WHERE id = ?', [id]);
    if (!driver) {
      return res.status(404).json({ error: 'Driver not found' });
    }

    const activeTrip = await db.get("SELECT id FROM trips WHERE driver_id = ? AND status IN ('Draft', 'Dispatched')", [id]);
    if (activeTrip) {
      return res.status(400).json({ error: 'Cannot delete driver. They are currently assigned to an active or pending trip.' });
    }

    await db.run('DELETE FROM drivers WHERE id = ?', [id]);
    return res.json({ message: 'Driver deleted successfully' });
  } catch (error) {
    return handleServerError(res, error, 'DELETE /api/drivers/:id');
  }
});

// ---------------- TRIP ROUTES ----------------

app.get('/api/trips', authenticateToken, async (req, res) => {
  try {
    const db = await getDb();
    const trips = await db.all(`
      SELECT t.*, v.name_model as vehicle_name, v.registration_number as vehicle_reg, 
             d.name as driver_name, d.license_number as driver_license
      FROM trips t
      JOIN vehicles v ON t.vehicle_id = v.id
      JOIN drivers d ON t.driver_id = d.id
      ORDER BY t.id DESC
    `);
    return res.json(trips);
  } catch (error) {
    return handleServerError(res, error, 'GET /api/trips');
  }
});

app.post('/api/trips', authenticateToken, authorizeRoles('Fleet Manager', 'Driver'), async (req, res) => {
  const { source, destination, vehicle_id, driver_id, cargo_weight, planned_distance, revenue } = req.body;

  if (!source || !destination || !vehicle_id || !driver_id || cargo_weight === undefined || planned_distance === undefined) {
    return res.status(400).json({ error: 'Missing required trip fields' });
  }

  try {
    const db = await getDb();
    const tripId = await TripService.createTrip({
      source,
      destination,
      vehicleId: Number(vehicle_id),
      driverId: Number(driver_id),
      cargoWeight: Number(cargo_weight),
      plannedDistance: Number(planned_distance),
      revenue: Number(revenue || 0)
    });

    const newTrip = await db.get('SELECT * FROM trips WHERE id = ?', [tripId]);
    return res.status(201).json(newTrip);
  } catch (error) {
    if (error && error.isBusinessError) {
      return res.status(error.status || 400).json({ error: error.message });
    }
    return handleServerError(res, error, 'POST /api/trips');
  }
});

app.put('/api/trips/:id/dispatch', authenticateToken, authorizeRoles('Fleet Manager'), validatePositiveIntParam('id'), async (req, res) => {
  const { id } = req.params;

  try {
    await TripService.dispatchTrip(Number(id));
    return res.json({ message: 'Trip dispatched successfully. Vehicle and driver status set to On Trip.' });
  } catch (error) {
    if (error && error.isBusinessError) {
      return res.status(error.status || 400).json({ error: error.message });
    }
    return handleServerError(res, error, 'PUT /api/trips/:id/dispatch');
  }
});

app.put('/api/trips/:id/complete', authenticateToken, authorizeRoles('Fleet Manager'), validatePositiveIntParam('id'), async (req, res) => {
  const { id } = req.params;
  const { final_odometer, fuel_liters, fuel_cost } = req.body;

  if (final_odometer === undefined || Number.isNaN(Number(final_odometer))) {
    return res.status(400).json({ error: 'Final odometer reading is required to complete the trip.' });
  }

  try {
    await TripService.completeTrip(Number(id), {
      finalOdometer: Number(final_odometer),
      fuelLiters: Number(fuel_liters || 0),
      fuelCost: Number(fuel_cost || 0)
    });
    return res.json({ message: 'Trip completed successfully.' });
  } catch (error) {
    if (error && error.isBusinessError) {
      return res.status(error.status || 400).json({ error: error.message });
    }
    return handleServerError(res, error, 'PUT /api/trips/:id/complete');
  }
});

app.put('/api/trips/:id/cancel', authenticateToken, authorizeRoles('Fleet Manager'), validatePositiveIntParam('id'), async (req, res) => {
  const { id } = req.params;

  try {
    await TripService.cancelTrip(Number(id));
    return res.json({ message: 'Trip cancelled successfully.' });
  } catch (error) {
    if (error && error.isBusinessError) {
      return res.status(error.status || 400).json({ error: error.message });
    }
    return handleServerError(res, error, 'PUT /api/trips/:id/cancel');
  }
});

// ---------------- MAINTENANCE ROUTES ----------------

app.get('/api/maintenance', authenticateToken, async (req, res) => {
  try {
    const db = await getDb();
    const logs = await db.all(`
      SELECT m.*, v.name_model as vehicle_name, v.registration_number as vehicle_reg
      FROM maintenance_logs m
      JOIN vehicles v ON m.vehicle_id = v.id
      ORDER BY m.id DESC
    `);
    return res.json(logs);
  } catch (error) {
    return handleServerError(res, error, 'GET /api/maintenance');
  }
});

app.post('/api/maintenance', authenticateToken, authorizeRoles('Fleet Manager'), async (req, res) => {
  const { vehicle_id, description, cost, start_date, notes } = req.body;

  if (!vehicle_id || !description || !start_date) {
    return res.status(400).json({ error: 'Missing required maintenance fields' });
  }

  try {
    const db = await getDb();
    const vehicle = await db.get('SELECT * FROM vehicles WHERE id = ?', [vehicle_id]);
    if (!vehicle) return res.status(404).json({ error: 'Vehicle not found' });

    if (vehicle.status === 'On Trip') {
      return res.status(400).json({ error: 'Cannot put a vehicle in maintenance while it is on a trip.' });
    }

    const logId = await withTransaction(async (tx) => {
      const result = await tx.run(
        `INSERT INTO maintenance_logs (vehicle_id, description, status, cost, start_date, notes) 
         VALUES (?, ?, 'Active', ?, ?, ?)`,
        [vehicle_id, description, cost || 0, start_date, notes || '']
      );

      await tx.run("UPDATE vehicles SET status = 'In Shop' WHERE id = ?", [vehicle_id]);
      return result.lastID;
    });

    return res.status(201).json({ id: logId, message: 'Maintenance record created. Vehicle set to In Shop.' });
  } catch (error) {
    return handleServerError(res, error, 'POST /api/maintenance');
  }
});

app.put('/api/maintenance/:id/close', authenticateToken, authorizeRoles('Fleet Manager'), validatePositiveIntParam('id'), async (req, res) => {
  const { id } = req.params;
  const { cost, end_date, notes } = req.body;

  const resolvedEndDate = end_date || new Date().toISOString().split('T')[0];

  try {
    const db = await getDb();
    const log = await db.get('SELECT * FROM maintenance_logs WHERE id = ?', [id]);
    if (!log) return res.status(404).json({ error: 'Maintenance record not found' });
    if (log.status === 'Closed') return res.status(400).json({ error: 'Maintenance record is already closed.' });

    const vehicle = await db.get('SELECT * FROM vehicles WHERE id = ?', [log.vehicle_id]);
    if (!vehicle) return res.status(404).json({ error: 'Associated vehicle not found' });

    await withTransaction(async (tx) => {
      const finalCost = cost !== undefined ? Number(cost) : Number(log.cost);
      await tx.run(
        "UPDATE maintenance_logs SET status = 'Closed', cost = ?, end_date = ?, notes = ? WHERE id = ?",
        [finalCost, resolvedEndDate, notes || log.notes, id]
      );

      if (finalCost > 0) {
        await tx.run(
          `INSERT INTO expenses (vehicle_id, type, cost, date, description) 
           VALUES (?, 'Maintenance', ?, ?, ?)`,
          [log.vehicle_id, finalCost, resolvedEndDate, `Maintenance: ${log.description}`]
        );
      }

      const nextStatus = vehicle.status === 'Retired' ? 'Retired' : 'Available';
      await tx.run('UPDATE vehicles SET status = ? WHERE id = ?', [nextStatus, log.vehicle_id]);
    });

    return res.json({ message: 'Maintenance record closed and logged as expense. Vehicle restored to Available.' });
  } catch (error) {
    return handleServerError(res, error, 'PUT /api/maintenance/:id/close');
  }
});

// ---------------- FUEL & EXPENSE ROUTES ----------------

const VALID_EXPENSE_TYPES = ['Tolls', 'Maintenance', 'Insurance', 'Other'];

app.get('/api/expenses', authenticateToken, async (req, res) => {
  try {
    const db = await getDb();
    const fuelLogs = await db.all(`
      SELECT f.*, v.name_model as vehicle_name, v.registration_number as vehicle_reg 
      FROM fuel_logs f 
      JOIN vehicles v ON f.vehicle_id = v.id
      ORDER BY f.date DESC
    `);
    const generalExpenses = await db.all(`
      SELECT e.*, v.name_model as vehicle_name, v.registration_number as vehicle_reg 
      FROM expenses e 
      JOIN vehicles v ON e.vehicle_id = v.id
      ORDER BY e.date DESC
    `);
    return res.json({ fuelLogs, generalExpenses });
  } catch (error) {
    return handleServerError(res, error, 'GET /api/expenses');
  }
});

app.post('/api/expenses', authenticateToken, authorizeRoles('Fleet Manager', 'Financial Analyst'), async (req, res) => {
  const { vehicle_id, type, cost, date, description } = req.body;

  if (!vehicle_id || !type || cost === undefined || !date) {
    return res.status(400).json({ error: 'Missing required expense fields' });
  }

  if (!VALID_EXPENSE_TYPES.includes(type)) {
    return res.status(400).json({ error: 'Invalid expense category' });
  }

  if (Number.isNaN(Number(cost)) || Number(cost) <= 0) {
    return res.status(400).json({ error: 'Expense cost must be a positive number' });
  }

  try {
    const db = await getDb();
    const vehicle = await db.get('SELECT id FROM vehicles WHERE id = ?', [vehicle_id]);
    if (!vehicle) return res.status(404).json({ error: 'Vehicle not found' });

    await db.run(
      'INSERT INTO expenses (vehicle_id, type, cost, date, description) VALUES (?, ?, ?, ?, ?)',
      [vehicle_id, type, Number(cost), date, description || '']
    );

    return res.status(201).json({ message: 'Expense logged successfully' });
  } catch (error) {
    return handleServerError(res, error, 'POST /api/expenses');
  }
});

// ---------------- REPORT & ANALYTICS ROUTES ----------------

app.get('/api/reports/overview', authenticateToken, async (req, res) => {
  const { type, region, status } = req.query;

  if (status && !VALID_VEHICLE_STATUSES.includes(status)) {
    return res.status(400).json({ error: 'Invalid vehicle status filter' });
  }

  try {
    const db = await getDb();

    const typeRegionClauses = [];
    const typeRegionParams = [];
    const tripClauses = [];

    if (type) {
      typeRegionClauses.push('type = ?');
      tripClauses.push('v.type = ?');
      typeRegionParams.push(type);
    }
    if (region) {
      typeRegionClauses.push('region = ?');
      tripClauses.push('v.region = ?');
      typeRegionParams.push(region);
    }

    const buildVehicleQuery = (defaultStatusClause) => {
      const clauses = [];
      const params = [];
      if (status) {
        clauses.push('status = ?');
        params.push(status);
      } else {
        clauses.push(defaultStatusClause);
      }
      clauses.push(...typeRegionClauses);
      params.push(...typeRegionParams);
      return {
        sql: `SELECT COUNT(*) as count FROM vehicles WHERE ${clauses.join(' AND ')}`,
        params
      };
    };

    const qTotal = buildVehicleQuery("status != 'Retired'");
    const qActive = buildVehicleQuery("status = 'On Trip'");
    const qAvail = buildVehicleQuery("status = 'Available'");
    const qMaint = buildVehicleQuery("status = 'In Shop'");

    const activeVehicles = await db.get(qActive.sql, qActive.params);
    const availableVehicles = await db.get(qAvail.sql, qAvail.params);
    const maintenanceVehicles = await db.get(qMaint.sql, qMaint.params);
    const totalVehicles = await db.get(qTotal.sql, qTotal.params);

    const tripSuffix = tripClauses.length ? ` AND ${tripClauses.join(' AND ')}` : '';

    const activeTrips = await db.get(
      `SELECT COUNT(*) as count FROM trips t
       JOIN vehicles v ON t.vehicle_id = v.id
       WHERE t.status = 'Dispatched'${tripSuffix}`,
      typeRegionParams
    );

    const pendingTrips = await db.get(
      `SELECT COUNT(*) as count FROM trips t
       JOIN vehicles v ON t.vehicle_id = v.id
       WHERE t.status = 'Draft'${tripSuffix}`,
      typeRegionParams
    );

    let driversQuery = "SELECT COUNT(*) as count FROM drivers WHERE status IN ('Available', 'On Trip')";
    const driverParams = [];
    if (type || region) {
      driversQuery = `
        SELECT COUNT(DISTINCT d.id) as count FROM drivers d
        LEFT JOIN trips t ON t.driver_id = d.id AND t.status = 'Dispatched'
        LEFT JOIN vehicles v ON t.vehicle_id = v.id
        WHERE d.status IN ('Available', 'On Trip')
      `;
      if (type) {
        driversQuery += ' AND (v.type = ? OR v.type IS NULL)';
        driverParams.push(type);
      }
      if (region) {
        driversQuery += ' AND (v.region = ? OR v.region IS NULL)';
        driverParams.push(region);
      }
    }
    const driversOnDuty = await db.get(driversQuery, driverParams);

    const activeCount = Number(activeVehicles.count || 0);
    const totalCount = Number(totalVehicles.count || 0);
    const utilization = totalCount > 0 ? Math.round((activeCount / totalCount) * 100) : 0;

    return res.json({
      activeVehicles: activeCount,
      availableVehicles: Number(availableVehicles.count || 0),
      maintenanceVehicles: Number(maintenanceVehicles.count || 0),
      activeTrips: Number(activeTrips.count || 0),
      pendingTrips: Number(pendingTrips.count || 0),
      driversOnDuty: Number(driversOnDuty.count || 0),
      fleetUtilization: utilization
    });
  } catch (error) {
    return handleServerError(res, error, 'GET /api/reports/overview');
  }
});

const REPORT_DETAIL_SQL = `
  SELECT
    v.id,
    v.registration_number,
    v.name_model,
    v.type,
    v.acquisition_cost,
    v.odometer,
    COALESCE(f.total_liters, 0) AS totalFuelLiters,
    COALESCE(f.total_fuel_cost, 0) AS totalFuelCost,
    COALESCE(e.total_expense_cost, 0) AS totalMaintenanceCost,
    COALESCE(t.total_distance, 0) AS totalDistance,
    COALESCE(t.total_revenue, 0) AS totalRevenue
  FROM vehicles v
  LEFT JOIN (
    SELECT vehicle_id, SUM(liters) AS total_liters, SUM(cost) AS total_fuel_cost
    FROM fuel_logs
    GROUP BY vehicle_id
  ) f ON f.vehicle_id = v.id
  LEFT JOIN (
    SELECT vehicle_id, SUM(cost) AS total_expense_cost
    FROM expenses
    GROUP BY vehicle_id
  ) e ON e.vehicle_id = v.id
  LEFT JOIN (
    SELECT vehicle_id, SUM(planned_distance) AS total_distance, SUM(revenue) AS total_revenue
    FROM trips
    WHERE status = 'Completed'
    GROUP BY vehicle_id
  ) t ON t.vehicle_id = v.id
  ORDER BY v.id ASC
`;

function mapVehicleReportRow(v) {
  const totalFuelCost = Number(v.totalFuelCost || 0);
  const totalFuelLiters = Number(v.totalFuelLiters || 0);
  const totalMaintenanceCost = Number(v.totalMaintenanceCost || 0);
  const totalRevenue = Number(v.totalRevenue || 0);
  const totalDistance = Number(v.totalDistance || 0);
  const acqCost = Number(v.acquisition_cost || 0);

  const totalOpCost = totalFuelCost + totalMaintenanceCost;
  const fuelEfficiency = totalFuelLiters > 0 ? (totalDistance / totalFuelLiters).toFixed(2) : 0;
  const roi = acqCost > 0 ? ((totalRevenue - totalOpCost) / acqCost).toFixed(4) : 0;

  return {
    id: v.id,
    registration_number: v.registration_number,
    name_model: v.name_model,
    type: v.type,
    acquisition_cost: acqCost,
    odometer: Number(v.odometer || 0),
    totalDistance,
    totalFuelLiters,
    totalFuelCost,
    totalMaintenanceCost,
    totalOpCost,
    totalRevenue,
    fuelEfficiency,
    roi
  };
}

app.get('/api/reports/detail', authenticateToken, async (req, res) => {
  try {
    const db = await getDb();
    const rows = await db.all(REPORT_DETAIL_SQL);
    return res.json(rows.map(mapVehicleReportRow));
  } catch (error) {
    return handleServerError(res, error, 'GET /api/reports/detail');
  }
});

app.get('/api/reports/export', authenticateToken, async (req, res) => {
  try {
    const db = await getDb();
    const rows = await db.all(REPORT_DETAIL_SQL);

    let csv = 'Registration Number,Model/Name,Type,Odometer (km),Acquisition Cost,Total Distance (km),Total Fuel Cost,Total Maintenance Cost,Total Revenue,Total Op Cost,ROI\n';

    for (const raw of rows) {
      const r = mapVehicleReportRow(raw);
      csv += [
        sanitizeCsvCell(r.registration_number),
        sanitizeCsvCell(r.name_model),
        sanitizeCsvCell(r.type),
        r.odometer,
        r.acquisition_cost,
        r.totalDistance,
        r.totalFuelCost,
        r.totalMaintenanceCost,
        r.totalRevenue,
        r.totalOpCost,
        r.roi
      ].join(',') + '\n';
    }

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename=transitops_fleet_report.csv');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    return res.status(200).send(csv);
  } catch (error) {
    return handleServerError(res, error, 'GET /api/reports/export');
  }
});

// -------- VEHICLE DOCUMENTS ROUTES (AUTHENTICATED & PATH-CONTAINED) --------

app.get('/api/vehicles/:id/documents', authenticateToken, validatePositiveIntParam('id'), async (req, res) => {
  const vehicleId = req.params.id;
  try {
    const db = await getDb();
    const vehicle = await db.get('SELECT id FROM vehicles WHERE id = ?', [vehicleId]);
    if (!vehicle) return res.status(404).json({ error: 'Vehicle not found' });

    const files = fs.readdirSync(uploadDir)
      .filter((f) => isSafeStoredFilename(f, vehicleId))
      .map((f) => ({
        name: f.replace(/^vehicle-\d+-\d+-[a-f0-9]+-(.*)$/, '$1').replace(/^vehicle-\d+-\d+-(.*)$/, '$1'),
        filename: f,
        url: `/api/vehicles/${vehicleId}/documents/${encodeURIComponent(f)}/download`
      }));
    return res.json(files);
  } catch (error) {
    return handleServerError(res, error, 'GET /api/vehicles/:id/documents');
  }
});

app.get('/api/vehicles/:id/documents/:filename/download', authenticateToken, validatePositiveIntParam('id'), async (req, res) => {
  const vehicleId = req.params.id;
  const filename = req.params.filename;

  if (!isSafeStoredFilename(filename, vehicleId)) {
    return res.status(400).json({ error: 'Invalid document filename' });
  }

  const resolvedPath = path.resolve(uploadDir, filename);
  if (!fs.existsSync(resolvedPath)) {
    return res.status(404).json({ error: 'File not found' });
  }

  const downloadName = filename.replace(/^vehicle-\d+-\d+-[a-f0-9]+-(.*)$/, '$1');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  return res.download(filename, downloadName, { root: uploadDir });
});

app.post(
  '/api/vehicles/:id/documents',
  authenticateToken,
  authorizeRoles('Fleet Manager'),
  validatePositiveIntParam('id'),
  upload.single('document'),
  async (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
    const vehicleId = req.params.id;

    try {
      const db = await getDb();
      const vehicle = await db.get('SELECT id FROM vehicles WHERE id = ?', [vehicleId]);
      if (!vehicle) {
        fs.unlink(req.file.path, () => {});
        return res.status(404).json({ error: 'Vehicle not found' });
      }

      return res.json({
        message: 'Document uploaded successfully',
        filename: req.file.filename,
        url: `/api/vehicles/${vehicleId}/documents/${encodeURIComponent(req.file.filename)}/download`
      });
    } catch (error) {
      fs.unlink(req.file.path, () => {});
      return handleServerError(res, error, 'POST /api/vehicles/:id/documents');
    }
  }
);

app.delete(
  '/api/vehicles/:id/documents/:filename',
  authenticateToken,
  authorizeRoles('Fleet Manager'),
  validatePositiveIntParam('id'),
  (req, res) => {
    const vehicleId = req.params.id;
    const filename = req.params.filename;

    if (!isSafeStoredFilename(filename, vehicleId)) {
      return res.status(400).json({ error: 'Invalid document path or vehicle mismatch' });
    }

    const resolvedPath = path.resolve(uploadDir, filename);
    if (!fs.existsSync(resolvedPath)) {
      return res.status(404).json({ error: 'File not found' });
    }

    fs.unlinkSync(resolvedPath);
    return res.json({ message: 'Document deleted' });
  }
);

// -------- EMAIL REMINDER ROUTE --------

app.post('/api/drivers/send-reminders', authenticateToken, authorizeRoles('Fleet Manager', 'Safety Officer'), async (req, res) => {
  try {
    const db = await getDb();
    const today = new Date().toISOString().split('T')[0];
    const thirtyDays = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];

    const drivers = await db.all(
      'SELECT * FROM drivers WHERE license_expiry_date <= ? ORDER BY license_expiry_date ASC',
      [thirtyDays]
    );

    if (drivers.length === 0) {
      return res.json({ message: 'No expiring licenses found. All drivers are compliant!', sent: 0 });
    }

    const driverSummaries = drivers.map((d) => ({
      name: d.name,
      license: d.license_number,
      expiry: d.license_expiry_date,
      expired: d.license_expiry_date < today
    }));

    const reminderList = drivers.map((d) => {
      const expired = d.license_expiry_date < today;
      return `• ${d.name} (${d.license_number}) — License ${expired ? 'EXPIRED' : 'expiring'} on ${d.license_expiry_date}`;
    }).join('\n');

    if (NODE_ENV === 'test' || process.env.DISABLE_ETHEREAL === 'true') {
      return res.json({
        message: `Reminders prepared for ${drivers.length} driver(s) (offline preview mode).`,
        sent: drivers.length,
        deliveryMode: 'offline-preview',
        drivers: driverSummaries,
        previewUrl: null
      });
    }

    try {
      const testAccount = await nodemailer.createTestAccount();
      const transporter = nodemailer.createTransport({
        host: 'smtp.ethereal.email',
        port: 587,
        secure: false,
        auth: { user: testAccount.user, pass: testAccount.pass }
      });

      const info = await transporter.sendMail({
        from: '"TransitOps Safety" <safety@transitops.com>',
        to: 'fleet-manager@transitops.com',
        subject: `TransitOps: ${drivers.length} Driver License Alert(s)`,
        text: `Dear Fleet Manager,\n\nThe following drivers require immediate attention:\n\n${reminderList}\n\nPlease ensure renewals are processed promptly.\n\nRegards,\nTransitOps Safety System`,
        html: `<h2>Driver License Alerts</h2><p>The following drivers require immediate attention:</p><ul>${drivers.map((d) => `<li><strong>${d.name}</strong> (${d.license_number}) — ${d.license_expiry_date < today ? '<span style="color:red">EXPIRED</span>' : 'Expiring'} on ${d.license_expiry_date}</li>`).join('')}</ul>`
      });

      return res.json({
        message: `Reminders sent for ${drivers.length} driver(s)!`,
        sent: drivers.length,
        deliveryMode: 'ethereal',
        drivers: driverSummaries,
        previewUrl: nodemailer.getTestMessageUrl(info) || null
      });
    } catch (smtpErr) {
      console.warn('[POST /api/drivers/send-reminders] Ethereal SMTP unreachable, returning offline preview:', smtpErr.message);
      return res.json({
        message: `Reminders prepared for ${drivers.length} driver(s) (offline preview mode).`,
        sent: drivers.length,
        deliveryMode: 'offline-preview',
        drivers: driverSummaries,
        previewUrl: null
      });
    }
  } catch (error) {
    return handleServerError(res, error, 'POST /api/drivers/send-reminders');
  }
});

// Express 5-safe API 404 & SPA fallback middleware
app.use((req, res) => {
  if (req.path.startsWith('/api/') || req.path === '/api') {
    return res.status(404).json({ error: 'API endpoint not found' });
  }
  if (req.method === 'GET') {
    return res.sendFile('index.html', { root: path.join(__dirname, '../frontend') });
  }
  return res.status(404).json({ error: 'Not found' });
});

// Global error handler (Multer, CORS, malformed JSON, unexpected errors)
app.use((err, req, res, next) => {
  if (err && (err instanceof multer.MulterError || err.code === 'INVALID_FILE_TYPE')) {
    return res.status(400).json({ error: err.message });
  }
  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'Invalid JSON payload' });
  }
  if (err && err.status === 403) {
    return res.status(403).json({ error: err.message });
  }
  return handleServerError(res, err, 'UnhandledExpressError');
});

// Server Initialization
if (require.main === module) {
  (async () => {
    try {
      await initDb();
      app.listen(PORT, () => {
        console.log(`TransitOps server running on http://localhost:${PORT}`);
      });
    } catch (error) {
      console.error('Failed to initialize database/server:', error);
      process.exit(1);
    }
  })();
}

module.exports = {
  app,
  initDb,
  sanitizeFilename,
  sanitizeCsvCell,
  isSafeStoredFilename
};
