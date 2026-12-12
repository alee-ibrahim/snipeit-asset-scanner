require('dotenv').config();

const express = require('express');
const cors = require('cors');
const axios = require('axios');
const Database = require('better-sqlite3');
const XLSX = require('xlsx');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const helmet = require('helmet');
const {
  loadSecurityConfig, safeEqual, clientIp, createLimiter, createLockout,
  createSessions, createOtp, sendLoginCode
} = require('./security');

const app = express();
const PORT = process.env.PORT || 3000;

// Snipe-IT configuration - update this to your Snipe-IT URL
const SNIPEIT_URL = process.env.SNIPEIT_URL || 'http://localhost:8080';

// Exits on unsafe production settings (weak ADMIN_PASSWORD, missing SESSION_SECRET, half-set RelayBoss)
const sec = loadSecurityConfig();
const sessions = createSessions(sec);
const otp = createOtp(sec);
const loginLockout = createLockout();

// Asset cache (stores processed assets for 10 minutes)
const assetCache = {
  data: null,
  timestamp: null,
  ttl: 10 * 60 * 1000 // 10 minutes
};

// Middleware
app.disable('x-powered-by');
// Only trust X-Forwarded-* / CF-Connecting-IP from proxies listed in TRUST_PROXY
app.set('trust proxy', sec.trustProxy);

// Security headers. The CSP allows what the PWA needs: the zxing wasm decoder ('wasm-unsafe-eval'),
// its module worker, blob:/data: images (photo previews) and the camera stream. Sonner/vaul/input-otp
// inject <style> tags, hence 'unsafe-inline' for styles only. No upgrade-insecure-requests so plain-HTTP
// LAN access keeps working.
app.use(helmet({
  contentSecurityPolicy: {
    useDefaults: false,
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "'wasm-unsafe-eval'"],
      workerSrc: ["'self'", 'blob:'],
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", 'data:', 'blob:'],
      mediaSrc: ["'self'", 'blob:', 'mediastream:'],
      fontSrc: ["'self'", 'data:'],
      connectSrc: ["'self'"],
      manifestSrc: ["'self'"],
      objectSrc: ["'none'"],
      baseUri: ["'self'"],
      formAction: ["'self'"],
      frameAncestors: ["'none'"]
    }
  },
  strictTransportSecurity: { maxAge: 15552000, includeSubDomains: false },
  crossOriginEmbedderPolicy: false,
  referrerPolicy: { policy: 'same-origin' }
}));
app.use((req, res, next) => {
  res.setHeader('Permissions-Policy', 'camera=(self), microphone=(), geolocation=(), payment=(), usb=()');
  next();
});

// CORS: same-origin only unless CORS_ORIGINS lists other origins. Cookies are never shared cross-origin.
if (sec.corsOrigins.length) {
  app.use('/api', cors({ origin: sec.corsOrigins, credentials: false }));
}

// Refuse cross-site state-changing requests (defence in depth on top of SameSite=Strict cookies)
app.use('/api', (req, res, next) => {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
  const origin = req.headers.origin;
  if (!origin) return next(); // non-browser client: no ambient cookies to abuse
  let host;
  try { host = new URL(origin).host; } catch { host = null; }
  if (host && host === req.get('host')) return next();
  if (sec.corsOrigins.includes(origin.replace(/\/+$/, ''))) return next();
  return res.status(403).json({ error: 'Cross-origin request refused' });
});

// Moderate per-IP limit on every API call (token-carrying calls proxy to Snipe-IT)
app.use('/api', createLimiter({ name: 'api', windowMs: 60 * 1000, max: sec.apiPerMinute }));

// Photos arrive as base64 data URLs (~1600px JPEG, usually < 1 MB): only that route takes large bodies
app.use('/api/manual-assets', express.json({ limit: '15mb' }));
app.use(express.json({ limit: '100kb' }));
// Built React frontend (web/ -> web/dist via `pnpm build`). Hashed assets are immutable;
// HTML, the service worker and the manifest must always revalidate so PWA updates land.
const WEB_DIST = path.join(__dirname, 'web', 'dist');
app.use(express.static(WEB_DIST, {
  index: false,
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('.wasm')) res.setHeader('Content-Type', 'application/wasm');
    if (filePath.includes(`${path.sep}assets${path.sep}`)) {
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    } else {
      res.setHeader('Cache-Control', 'no-cache');
    }
  }
}));

// Data directory (docker volume mounted at /app/db). Photos live next to the SQLite file
// so the existing volume persists both.
const DB_DIR = path.join(__dirname, 'db');
const PHOTO_DIR = path.join(DB_DIR, 'photos');
fs.mkdirSync(PHOTO_DIR, { recursive: true });

// Initialize SQLite database
const db = new Database(path.join(DB_DIR, 'audits.db'));

// Create tables
db.exec(`
  CREATE TABLE IF NOT EXISTS audits (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    asset_id INTEGER NOT NULL,
    asset_tag TEXT NOT NULL,
    asset_name TEXT,
    expected_location_id INTEGER,
    expected_location_name TEXT,
    actual_location_id INTEGER NOT NULL,
    actual_location_name TEXT NOT NULL,
    status TEXT NOT NULL,
    notes TEXT,
    user_name TEXT,
    snipeit_audit_posted INTEGER DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    resolved_at DATETIME,
    resolved_by TEXT
  )
`);

// Add resolved columns if they don't exist (for existing databases)
try {
  db.exec(`ALTER TABLE audits ADD COLUMN resolved_at DATETIME`);
} catch (e) { /* Column already exists */ }
try {
  db.exec(`ALTER TABLE audits ADD COLUMN resolved_by TEXT`);
} catch (e) { /* Column already exists */ }
try {
  db.exec(`ALTER TABLE audits ADD COLUMN sap_asset_number TEXT`);
} catch (e) { /* Column already exists */ }

// Assets recorded without a QR code ("No QR / Add manually" flow)
db.exec(`
  CREATE TABLE IF NOT EXISTS manual_assets (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    asset_number TEXT NOT NULL,
    description TEXT NOT NULL,
    notes TEXT,
    photo_file TEXT,
    location_id INTEGER,
    location_name TEXT,
    user_name TEXT,
    registered INTEGER NOT NULL DEFAULT 0,
    snipeit_asset_id INTEGER,
    snipeit_asset_tag TEXT,
    snipeit_asset_name TEXT,
    sap_asset_number TEXT,
    expected_location_name TEXT,
    audit_status TEXT,
    audit_id INTEGER,
    snipeit_audit_posted INTEGER DEFAULT 0,
    snipeit_photo_uploaded INTEGER DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )
`);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function snipeHeaders(apiToken) {
  return {
    'Authorization': `Bearer ${apiToken}`,
    'Accept': 'application/json',
    'Content-Type': 'application/json'
  };
}

function isAdmin(req) {
  return Boolean(sessions.current(req));
}

// Admin routes: a valid session cookie from /api/admin/login (+ code when RelayBoss is configured)
function requireAdmin(req, res, next) {
  if (!isAdmin(req)) return res.status(401).json({ error: 'Admin login required' });
  next();
}

// Resolve the Snipe-IT user behind an API token (cached 5 min per token hash).
// The display name matches what the scanner stores in audits.user_name.
const userCache = new Map();
const USER_CACHE_TTL = 5 * 60 * 1000;
function displayName(user) {
  if (!user) return 'Unknown';
  return `${user.first_name || ''} ${user.last_name || ''}`.trim() || user.username || 'Unknown';
}
async function resolveUser(apiToken) {
  const key = crypto.createHash('sha256').update(apiToken).digest('hex');
  const hit = userCache.get(key);
  if (hit && hit.exp > Date.now()) return hit.user;
  const response = await axios.get(`${SNIPEIT_URL}/api/v1/users/me`, { headers: snipeHeaders(apiToken) });
  const data = response.data || {};
  if (!data.id || data.status === 'error') {
    throw Object.assign(new Error('Snipe-IT rejected the API token'), { response: { status: 401 } });
  }
  const user = { id: data.id, username: data.username, name: displayName(data), raw: data };
  if (userCache.size > 1000) userCache.clear();
  userCache.set(key, { user, exp: Date.now() + USER_CACHE_TTL });
  return user;
}

// Token routes: require X-API-Token and resolve the user it belongs to (req.snipeUser)
async function requireUser(req, res, next) {
  const apiToken = req.headers['x-api-token'];
  if (!apiToken || typeof apiToken !== 'string') return res.status(401).json({ error: 'API token required' });
  try {
    req.snipeUser = await resolveUser(apiToken);
    next();
  } catch (error) {
    const status = error.response?.status;
    if (status === 401 || status === 403) return res.status(401).json({ error: 'Snipe-IT rejected the API token' });
    console.error('Error resolving user:', error.response?.data || error.message);
    res.status(502).json({ error: 'Could not reach Snipe-IT' });
  }
}

function safeFileName(s) {
  return String(s || 'user').replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 60) || 'user';
}

// Extract the SAP asset number from Snipe-IT custom fields
function extractSap(asset) {
  if (!asset || !asset.custom_fields) return null;
  const direct = asset.custom_fields['SAP Asset Number / ID'] || asset.custom_fields['SAP Asset Number'];
  if (direct) return direct.value || null;
  for (const [fieldName, fieldData] of Object.entries(asset.custom_fields)) {
    if (fieldName.toLowerCase().includes('sap') ||
        (fieldData && fieldData.field && fieldData.field.toLowerCase().includes('sap'))) {
      return (fieldData && fieldData.value) || null;
    }
  }
  return null;
}

// Find an asset by exact asset tag, or by SAP asset number. Returns the asset or null.
async function findAsset(apiToken, term) {
  const searchTerm = String(term || '').trim();
  if (!searchTerm) return null;
  const lower = searchTerm.toLowerCase();

  try {
    const tagResponse = await axios.get(`${SNIPEIT_URL}/api/v1/hardware/bytag/${encodeURIComponent(searchTerm)}`, {
      headers: snipeHeaders(apiToken)
    });
    if (tagResponse.data && tagResponse.data.id) return tagResponse.data;
  } catch (error) {
    if (error.response?.status === 401) throw error;
    // Not found by tag - fall through to search
  }

  const searchResponse = await axios.get(`${SNIPEIT_URL}/api/v1/hardware`, {
    headers: snipeHeaders(apiToken),
    params: { search: searchTerm, limit: 50 }
  });
  const assets = searchResponse.data.rows || [];

  const exactTag = assets.find(a => a.asset_tag && a.asset_tag.toLowerCase() === lower);
  if (exactTag) return exactTag;

  for (const asset of assets) {
    if (!asset.custom_fields) continue;
    for (const [fieldName, fieldData] of Object.entries(asset.custom_fields)) {
      const isSap = fieldName.toLowerCase().includes('sap') ||
        (fieldData && fieldData.field && fieldData.field.toLowerCase().includes('sap'));
      if (isSap && fieldData && fieldData.value && String(fieldData.value).toLowerCase() === lower) {
        return asset;
      }
    }
  }
  return null;
}

// Post an audit to Snipe-IT. Snipe-IT can answer HTTP 200 with {status:"error"}, so check the payload.
async function postSnipeAudit(apiToken, assetTag, locationId, note) {
  try {
    const response = await axios.post(`${SNIPEIT_URL}/api/v1/hardware/audit`, {
      asset_tag: assetTag,
      location_id: locationId,
      note
    }, { headers: snipeHeaders(apiToken) });
    if (response.data && response.data.status === 'error') {
      console.error('Snipe-IT audit rejected:', response.data.messages);
      return false;
    }
    return true;
  } catch (error) {
    console.error('Error posting audit to Snipe-IT:', error.response?.data || error.message);
    return false;
  }
}

// Attach a file to an asset (Snipe-IT: POST /api/v1/hardware/{id}/files, multipart "file[]").
async function uploadAssetPhoto(apiToken, assetId, filePath, notes) {
  try {
    const form = new FormData();
    const buffer = fs.readFileSync(filePath);
    form.append('file[]', new Blob([buffer], { type: 'image/jpeg' }), path.basename(filePath));
    if (notes) form.append('notes', notes);
    const response = await fetch(`${SNIPEIT_URL}/api/v1/hardware/${assetId}/files`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${apiToken}`, 'Accept': 'application/json' },
      body: form
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || data.status === 'error') {
      console.error('Snipe-IT photo upload failed:', response.status, data.messages || data);
      return false;
    }
    return true;
  } catch (error) {
    console.error('Error uploading photo to Snipe-IT:', error.message);
    return false;
  }
}

// Decode a data-URL photo and write it to the photos directory. Returns the file name.
const MAX_PHOTO_BYTES = 10 * 1024 * 1024;
function savePhoto(dataUrl) {
  const match = /^data:image\/(jpeg|jpg|png|webp);base64,([A-Za-z0-9+/=\s]+)$/.exec(dataUrl || '');
  if (!match) throw Object.assign(new Error('Photo must be a JPEG, PNG or WebP image'), { status: 400 });
  const buffer = Buffer.from(match[2], 'base64');
  if (buffer.length === 0 || buffer.length > MAX_PHOTO_BYTES) {
    throw Object.assign(new Error('Photo is empty or larger than 10 MB'), { status: 400 });
  }
  const ext = match[1] === 'jpeg' ? 'jpg' : match[1];
  const fileName = `${new Date().toISOString().slice(0, 10)}-${crypto.randomUUID()}.${ext}`;
  fs.writeFileSync(path.join(PHOTO_DIR, fileName), buffer);
  return fileName;
}

// Photo links carry an HMAC signature (keyed on a key derived from SESSION_SECRET) so <img> tags and
// Excel hyperlinks work without an admin session. Changing SESSION_SECRET revokes them.
function photoSig(fileName) {
  return crypto.createHmac('sha256', sec.photoKey).update(fileName).digest('hex').slice(0, 32);
}

function photoUrl(fileName, base = '') {
  if (!fileName) return null;
  return `${base}/api/photos/${encodeURIComponent(fileName)}?sig=${photoSig(fileName)}`;
}

// Absolute base for links in the Excel export. PUBLIC_URL wins; otherwise the request
// (req.protocol honours X-Forwarded-Proto only from trusted proxies).
function requestBase(req) {
  if (process.env.PUBLIC_URL) return process.env.PUBLIC_URL.replace(/\/+$/, '');
  return `${req.protocol}://${req.get('host')}`;
}

// API Routes

// Get Snipe-IT locations
app.get('/api/locations', async (req, res) => {
  const apiToken = req.headers['x-api-token'];

  if (!apiToken) {
    return res.status(401).json({ error: 'API token required' });
  }

  try {
    const response = await axios.get(`${SNIPEIT_URL}/api/v1/locations`, {
      headers: {
        'Authorization': `Bearer ${apiToken}`,
        'Accept': 'application/json',
        'Content-Type': 'application/json'
      }
    });

    // Return only top-level locations (parent_id is null)
    const locations = response.data.rows.filter(loc => !loc.parent_id);
    res.json(locations);
  } catch (error) {
    console.error('Error fetching locations:', error.response?.data || error.message);
    res.status(error.response?.status || 500).json({
      error: 'Failed to fetch locations',
      details: error.response?.data || error.message
    });
  }
});

// Search asset by asset tag or SAP number (for manual entry)
app.get('/api/assets/search', async (req, res) => {
  const apiToken = req.headers['x-api-token'];
  const { query } = req.query;

  if (!apiToken) {
    return res.status(401).json({ error: 'API token required' });
  }

  if (!query || query.trim() === '') {
    return res.status(400).json({ error: 'Search query required' });
  }

  try {
    const asset = await findAsset(apiToken, query);
    if (asset) return res.json(asset);
    return res.status(404).json({ error: 'Asset not found. Please check the asset tag or SAP number.' });
  } catch (error) {
    console.error('Error searching asset:', error.response?.data || error.message);
    res.status(error.response?.status || 500).json({
      error: 'Failed to search asset',
      details: error.response?.data || error.message
    });
  }
});

// Get asset by ID (extracted from QR URL)
app.get('/api/assets/:id', async (req, res) => {
  const apiToken = req.headers['x-api-token'];
  const { id } = req.params;

  if (!apiToken) {
    return res.status(401).json({ error: 'API token required' });
  }
  if (!/^\d+$/.test(id)) {
    return res.status(400).json({ error: 'Invalid asset id' });
  }

  try {
    const response = await axios.get(`${SNIPEIT_URL}/api/v1/hardware/${id}`, {
      headers: {
        'Authorization': `Bearer ${apiToken}`,
        'Accept': 'application/json',
        'Content-Type': 'application/json'
      }
    });

    res.json(response.data);
  } catch (error) {
    console.error('Error fetching asset:', error.response?.data || error.message);
    res.status(error.response?.status || 500).json({
      error: 'Failed to fetch asset',
      details: error.response?.data || error.message
    });
  }
});

// Get current user info
app.get('/api/user', async (req, res) => {
  const apiToken = req.headers['x-api-token'];

  if (!apiToken) {
    return res.status(401).json({ error: 'API token required' });
  }

  try {
    const response = await axios.get(`${SNIPEIT_URL}/api/v1/users/me`, {
      headers: {
        'Authorization': `Bearer ${apiToken}`,
        'Accept': 'application/json',
        'Content-Type': 'application/json'
      }
    });

    res.json(response.data);
  } catch (error) {
    console.error('Error fetching user:', error.response?.data || error.message);
    res.status(error.response?.status || 500).json({
      error: 'Failed to fetch user',
      details: error.response?.data || error.message
    });
  }
});

// Post audit to Snipe-IT and save locally
app.post('/api/audit', requireUser, async (req, res) => {
  const apiToken = req.headers['x-api-token'];
  const {
    asset_id,
    asset_tag,
    asset_name,
    sap_asset_number,
    expected_location_id,
    expected_location_name,
    actual_location_id,
    actual_location_name,
    notes
  } = req.body || {};
  // Who audited comes from the token, never from the request body
  const user_name = req.snipeUser.name;

  if (!asset_tag || !actual_location_id || !actual_location_name) {
    return res.status(400).json({ error: 'asset_tag and actual location are required' });
  }

  // Determine status
  const status = expected_location_id === actual_location_id ? 'match' : 'mismatch';

  // Post audit to Snipe-IT (continue to save locally even if Snipe-IT fails)
  const snipeitAuditPosted = await postSnipeAudit(
    apiToken, asset_tag, actual_location_id,
    notes || `Audit performed. Status: ${status}. Expected: ${expected_location_name}, Found at: ${actual_location_name}`
  ) ? 1 : 0;

  // Save to local database
  try {
    const stmt = db.prepare(`
      INSERT INTO audits (
        asset_id, asset_tag, asset_name, sap_asset_number,
        expected_location_id, expected_location_name,
        actual_location_id, actual_location_name,
        status, notes, user_name, snipeit_audit_posted
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const result = stmt.run(
      asset_id, asset_tag, asset_name, sap_asset_number || null,
      expected_location_id, expected_location_name,
      actual_location_id, actual_location_name,
      status, notes, user_name, snipeitAuditPosted
    );

    res.json({
      success: true,
      id: result.lastInsertRowid,
      status,
      snipeit_audit_posted: snipeitAuditPosted === 1
    });
  } catch (error) {
    console.error('Error saving audit:', error.message);
    res.status(500).json({ error: 'Failed to save audit' });
  }
});

// ---------------------------------------------------------------------------
// Admin login: password (+ one-time code via RelayBoss when configured) -> session cookie
// ---------------------------------------------------------------------------

const loginLimiter = createLimiter({ name: 'login', windowMs: 15 * 60 * 1000, max: sec.loginPer15Min });

function lockoutGuard(req, res, next) {
  const wait = loginLockout.lockedFor(clientIp(req));
  if (wait > 0) {
    res.setHeader('Retry-After', String(wait));
    return res.status(429).json({ error: `Too many failed attempts. Try again in ${Math.ceil(wait / 60)} min.`, retry_after: wait });
  }
  next();
}

app.get('/api/admin/session', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({ authenticated: isAdmin(req), otp_enabled: sec.otpEnabled, otp_length: sec.otpLength });
});

app.post('/api/admin/login', loginLimiter, lockoutGuard, async (req, res) => {
  const ip = clientIp(req);
  if (!sec.adminPassword) return res.status(503).json({ error: 'Admin login is disabled (ADMIN_PASSWORD not set)' });
  const password = req.body?.password;
  if (typeof password !== 'string' || !safeEqual(password, sec.adminPassword)) {
    loginLockout.fail(ip);
    console.warn(`Admin login: wrong password from ${ip}`);
    return res.status(401).json({ error: 'Invalid password' });
  }

  if (!sec.otpEnabled) {
    loginLockout.clear(ip);
    sessions.start(req, res);
    console.log(`Admin login from ${ip} (password only)`);
    return res.json({ success: true, otp_required: false });
  }

  const challenge = otp.create();
  const sentTo = await sendLoginCode(sec, challenge.code, ip);
  if (!sentTo.length) {
    otp.discard(challenge.id);
    return res.status(502).json({ error: 'Could not send the login code. Try again later.' });
  }
  console.log(`Admin login code sent for ${ip} to ${sentTo.join(', ')}`);
  res.json({
    success: true,
    otp_required: true,
    challenge: challenge.id,
    sent_to: sentTo,
    expires_in: Math.round(sec.otpTtlMs / 1000),
    otp_length: sec.otpLength
  });
});

app.post('/api/admin/verify-otp', loginLimiter, lockoutGuard, (req, res) => {
  const ip = clientIp(req);
  if (!sec.otpEnabled) return res.status(400).json({ error: 'Login codes are not enabled' });
  const { challenge, code } = req.body || {};
  const result = otp.check(challenge, typeof code === 'string' ? code.trim() : code);
  if (result === 'ok') {
    loginLockout.clear(ip);
    sessions.start(req, res);
    console.log(`Admin login from ${ip} (password + code)`);
    return res.json({ success: true });
  }
  loginLockout.fail(ip);
  console.warn(`Admin login: ${result} code from ${ip}`);
  if (result === 'expired') {
    return res.status(410).json({ error: 'The code expired or was used up. Log in again.', restart: true });
  }
  res.status(401).json({ error: 'Wrong code' });
});

app.post('/api/admin/logout', (req, res) => {
  sessions.end(req, res);
  res.json({ success: true });
});

// Get all audits (for admin dashboard)
app.get('/api/audits', requireAdmin, (req, res) => {
  try {
    const stmt = db.prepare('SELECT * FROM audits ORDER BY created_at DESC');
    const audits = stmt.all();
    res.json(audits);
  } catch (error) {
    console.error('Error fetching audits:', error.message);
    res.status(500).json({ error: 'Failed to fetch audits' });
  }
});

// The caller's own audits. The user comes from X-API-Token (Snipe-IT /users/me); the legacy
// :username path segment is ignored, so nobody can read another user's records.
app.get(['/api/audits/mine', '/api/audits/user/:username'], requireUser, (req, res) => {
  try {
    const stmt = db.prepare('SELECT * FROM audits WHERE user_name = ? ORDER BY created_at DESC');
    const audits = stmt.all(req.snipeUser.name);
    res.json(audits);
  } catch (error) {
    console.error('Error fetching user audits:', error.message);
    res.status(500).json({ error: 'Failed to fetch user audits' });
  }
});

// Export audits to Excel (admin - all audits)
app.get('/api/audits/export', requireAdmin, (req, res) => {
  try {
    const stmt = db.prepare('SELECT * FROM audits ORDER BY created_at DESC');
    const audits = stmt.all();

    // Transform data for Excel
    const exportData = audits.map(audit => ({
      'ID': audit.id,
      'Asset Tag': audit.asset_tag,
      'Asset Name': audit.asset_name,
      'SAP Asset Number': audit.sap_asset_number || '',
      'Expected Location': audit.expected_location_name,
      'Actual Location': audit.actual_location_name,
      'Status': audit.status.toUpperCase(),
      'Notes': audit.notes,
      'Audited By': audit.user_name,
      'Posted to Snipe-IT': audit.snipeit_audit_posted ? 'Yes' : 'No',
      'Date': audit.created_at
    }));

    const ws = XLSX.utils.json_to_sheet(exportData);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Audits');

    const manualRows = db.prepare('SELECT * FROM manual_assets ORDER BY created_at DESC, id DESC').all();
    const manualSheet = XLSX.utils.json_to_sheet(manualAssetSheetRows(manualRows, requestBase(req), true));
    linkPhotoColumn(manualSheet);
    XLSX.utils.book_append_sheet(wb, manualSheet, 'No-QR Assets');

    const buffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });

    res.setHeader('Content-Disposition', 'attachment; filename=audit_report.xlsx');
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.send(buffer);
  } catch (error) {
    console.error('Error exporting audits:', error.message);
    res.status(500).json({ error: 'Failed to export audits' });
  }
});

// Export audits for specific user (user export)
app.get(['/api/audits/export/mine', '/api/audits/export/user/:username'], requireUser, (req, res) => {
  const username = req.snipeUser.name;
  try {
    const stmt = db.prepare('SELECT * FROM audits WHERE user_name = ? ORDER BY created_at DESC');
    const audits = stmt.all(username);

    // Transform data for Excel
    const exportData = audits.map(audit => ({
      'ID': audit.id,
      'Asset Tag': audit.asset_tag,
      'Asset Name': audit.asset_name,
      'SAP Asset Number': audit.sap_asset_number || '',
      'Expected Location': audit.expected_location_name,
      'Actual Location': audit.actual_location_name,
      'Status': audit.status.toUpperCase(),
      'Notes': audit.notes,
      'Date': audit.created_at
    }));

    const ws = XLSX.utils.json_to_sheet(exportData);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'My Audits');

    const myManual = db.prepare('SELECT * FROM manual_assets WHERE user_name = ? ORDER BY created_at DESC, id DESC').all(username);
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(manualAssetSheetRows(myManual, '', false)), 'My No-QR Assets');

    const buffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });

    res.setHeader('Content-Disposition', `attachment; filename=my_audits_${safeFileName(username)}.xlsx`);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.send(buffer);
  } catch (error) {
    console.error('Error exporting user audits:', error.message);
    res.status(500).json({ error: 'Failed to export user audits' });
  }
});

// Get all assets from Snipe-IT with audit info (admin only)
app.get('/api/snipeit/assets', requireAdmin, async (req, res) => {
  const apiToken = req.headers['x-api-token'];
  const forceRefresh = req.query.refresh === 'true';

  if (!apiToken) {
    return res.status(401).json({ error: 'Snipe-IT API token required' });
  }

  // Check cache first (unless force refresh requested)
  const now = Date.now();
  if (!forceRefresh && assetCache.data && assetCache.timestamp && (now - assetCache.timestamp) < assetCache.ttl) {
    console.log('Returning cached assets data');
    return res.json({
      ...assetCache.data,
      cached: true,
      cache_age: Math.round((now - assetCache.timestamp) / 1000)
    });
  }

  try {
    console.log('Fetching fresh assets from Snipe-IT...');

    // Fetch all assets from Snipe-IT with pagination
    let allAssets = [];
    let offset = 0;
    const limit = 500;
    let hasMore = true;

    while (hasMore) {
      const response = await axios.get(`${SNIPEIT_URL}/api/v1/hardware`, {
        headers: {
          'Authorization': `Bearer ${apiToken}`,
          'Accept': 'application/json',
          'Content-Type': 'application/json'
        },
        params: {
          limit: limit,
          offset: offset,
          sort: 'asset_tag',
          order: 'asc'
        }
      });

      const assets = response.data.rows || [];
      allAssets = allAssets.concat(assets);
      console.log(`Fetched ${allAssets.length} of ${response.data.total} assets...`);

      if (assets.length < limit || allAssets.length >= response.data.total) {
        hasMore = false;
      } else {
        offset += limit;
      }
    }

    // Helper to extract date from Snipe-IT format (can be string or { datetime, formatted })
    const extractDate = (dateField) => {
      if (!dateField) return null;
      if (typeof dateField === 'string') return dateField;
      if (typeof dateField === 'object' && dateField.datetime) return dateField.datetime;
      if (typeof dateField === 'object' && dateField.formatted) return dateField.formatted;
      return null;
    };

    const parseDate = (dateField) => {
      const dateStr = extractDate(dateField);
      if (!dateStr) return null;
      const date = new Date(dateStr);
      return isNaN(date.getTime()) ? null : date;
    };

    // Process assets to extract audit info
    const currentYear = new Date().getFullYear();
    const currentYearStart = new Date(currentYear, 0, 1);

    const processedAssets = allAssets.map(asset => {
      const lastAuditDate = parseDate(asset.last_audit_date);
      const nextAuditDate = parseDate(asset.next_audit_date);

      // Extract SAP Asset Number from custom fields (field #17)
      let sapAssetNumber = null;
      if (asset.custom_fields && Object.keys(asset.custom_fields).length > 0) {
        // Try exact field name match first
        const sapField = asset.custom_fields['SAP Asset Number / ID'] ||
                         asset.custom_fields['SAP Asset Number'];

        if (sapField) {
          sapAssetNumber = sapField.value || null;
        } else {
          // Search through all custom fields for SAP-related field
          for (const [fieldName, fieldData] of Object.entries(asset.custom_fields)) {
            if (fieldName.toLowerCase().includes('sap') ||
                (fieldData && fieldData.field && fieldData.field.toLowerCase().includes('sap'))) {
              sapAssetNumber = fieldData.value || null;
              break;
            }
          }
        }
      }

      return {
        id: asset.id,
        asset_tag: asset.asset_tag,
        name: asset.name,
        serial: asset.serial,
        model: asset.model?.name || null,
        category: asset.category?.name || null,
        location: asset.location?.name || null,
        location_id: asset.location?.id || null,
        assigned_to: asset.assigned_to?.name || null,
        status: asset.status_label?.name || null,
        sap_asset_number: sapAssetNumber,
        last_audit_date: extractDate(asset.last_audit_date),
        next_audit_date: extractDate(asset.next_audit_date),
        never_audited: !asset.last_audit_date,
        not_audited_this_year: lastAuditDate ? lastAuditDate < currentYearStart : true,
        audit_overdue: nextAuditDate ? nextAuditDate < new Date() : false
      };
    });

    // Separate into categories
    const neverAudited = processedAssets.filter(a => a.never_audited);
    const notAuditedThisYear = processedAssets.filter(a => !a.never_audited && a.not_audited_this_year);
    const auditOverdue = processedAssets.filter(a => a.audit_overdue);

    const result = {
      total: allAssets.length,
      never_audited: neverAudited,
      not_audited_this_year: notAuditedThisYear,
      audit_overdue: auditOverdue,
      all_assets: processedAssets
    };

    // Store in cache
    assetCache.data = result;
    assetCache.timestamp = now;
    console.log(`Cached ${allAssets.length} assets`);

    res.json({
      ...result,
      cached: false,
      cache_age: 0
    });
  } catch (error) {
    console.error('Error fetching assets from Snipe-IT:', error.response?.data || error.message);
    res.status(error.response?.status || 500).json({
      error: 'Failed to fetch assets from Snipe-IT',
      details: error.response?.data || error.message
    });
  }
});

// Update asset location in Snipe-IT (admin only)
app.patch('/api/assets/:id/location', requireAdmin, async (req, res) => {
  const apiToken = req.headers['x-api-token'];
  const { location_id } = req.body || {};
  const { id } = req.params;

  if (!apiToken) {
    return res.status(401).json({ error: 'Snipe-IT API token required' });
  }

  if (!location_id) {
    return res.status(400).json({ error: 'location_id is required' });
  }
  if (!/^\d+$/.test(id)) {
    return res.status(400).json({ error: 'Invalid asset id' });
  }

  try {
    const response = await axios.patch(`${SNIPEIT_URL}/api/v1/hardware/${id}`, {
      rtd_location_id: location_id
    }, {
      headers: {
        'Authorization': `Bearer ${apiToken}`,
        'Accept': 'application/json',
        'Content-Type': 'application/json'
      }
    });

    res.json({ success: true, asset: response.data });
  } catch (error) {
    console.error('Error updating asset location:', error.response?.data || error.message);
    res.status(error.response?.status || 500).json({
      error: 'Failed to update asset location',
      details: error.response?.data || error.message
    });
  }
});

// Resolve mismatch audits (update location in Snipe-IT and mark as resolved)
app.post('/api/audits/resolve', requireAdmin, async (req, res) => {
  const apiToken = req.headers['x-api-token'];
  const { audit_ids, resolved_by } = req.body || {};

  if (!apiToken) {
    return res.status(401).json({ error: 'Snipe-IT API token required' });
  }

  if (!audit_ids || !Array.isArray(audit_ids) || audit_ids.length === 0) {
    return res.status(400).json({ error: 'audit_ids array is required' });
  }

  const results = [];
  const errors = [];

  for (const auditId of audit_ids) {
    try {
      // Get the audit record
      const audit = db.prepare('SELECT * FROM audits WHERE id = ?').get(auditId);

      if (!audit) {
        errors.push({ id: auditId, error: 'Audit not found' });
        continue;
      }

      if (audit.status !== 'mismatch') {
        errors.push({ id: auditId, error: 'Audit is not a mismatch' });
        continue;
      }

      if (audit.resolved_at) {
        errors.push({ id: auditId, error: 'Already resolved' });
        continue;
      }

      // Update asset location in Snipe-IT
      await axios.patch(`${SNIPEIT_URL}/api/v1/hardware/${audit.asset_id}`, {
        rtd_location_id: audit.actual_location_id
      }, {
        headers: {
          'Authorization': `Bearer ${apiToken}`,
          'Accept': 'application/json',
          'Content-Type': 'application/json'
        }
      });

      // Mark audit as resolved in local DB
      const now = new Date().toISOString();
      db.prepare(`
        UPDATE audits
        SET status = 'resolved', resolved_at = ?, resolved_by = ?
        WHERE id = ?
      `).run(now, resolved_by || 'Admin', auditId);

      results.push({ id: auditId, success: true });
    } catch (error) {
      console.error(`Error resolving audit ${auditId}:`, error.response?.data || error.message);
      errors.push({
        id: auditId,
        error: error.response?.data?.messages || error.message
      });
    }
  }

  res.json({
    success: errors.length === 0,
    resolved: results.length,
    failed: errors.length,
    results,
    errors
  });
});

// ---------------------------------------------------------------------------
// No-QR assets: asset number + description + photo, recorded without scanning
// ---------------------------------------------------------------------------

app.post('/api/manual-assets', requireUser, async (req, res) => {
  const apiToken = req.headers['x-api-token'];
  req.body = req.body || {};

  const assetNumber = String(req.body.asset_number || '').trim();
  const description = String(req.body.description || '').trim();
  const notes = String(req.body.notes || '').trim() || null;
  const locationId = parseInt(req.body.location_id, 10) || null;
  const locationName = req.body.location_name || null;
  const userName = req.snipeUser.name; // from the token, never the body

  if (!assetNumber) return res.status(400).json({ error: 'Asset number is required' });
  if (!description) return res.status(400).json({ error: 'Description is required' });
  if (!req.body.photo) return res.status(400).json({ error: 'A photo of the asset is required' });
  if (!locationId) return res.status(400).json({ error: 'Select your current location first' });

  let photoFile;
  try {
    photoFile = savePhoto(req.body.photo);
  } catch (error) {
    return res.status(error.status || 500).json({ error: error.message });
  }

  // Look the number up in Snipe-IT (asset tag or SAP number). Never create assets there.
  let asset = null;
  try {
    asset = await findAsset(apiToken, assetNumber);
  } catch (error) {
    if (error.response?.status === 401) {
      fs.rmSync(path.join(PHOTO_DIR, photoFile), { force: true });
      return res.status(401).json({ error: 'Snipe-IT rejected the API token' });
    }
    console.error('Lookup failed, saving as unregistered:', error.response?.data || error.message);
  }

  const record = {
    asset_number: assetNumber,
    description,
    notes,
    photo_file: photoFile,
    location_id: locationId,
    location_name: locationName,
    user_name: userName,
    registered: 0,
    snipeit_asset_id: null,
    snipeit_asset_tag: null,
    snipeit_asset_name: null,
    sap_asset_number: null,
    expected_location_name: null,
    audit_status: null,
    audit_id: null,
    snipeit_audit_posted: 0,
    snipeit_photo_uploaded: 0
  };

  if (asset) {
    const expectedId = asset.location?.id ?? null;
    const expectedName = asset.location?.name || 'Not assigned';
    const status = expectedId === locationId ? 'match' : 'mismatch';
    const auditNote = [
      `Audit without QR (photo). Status: ${status}. Expected: ${expectedName}, Found at: ${locationName}.`,
      `Description: ${description}`,
      notes
    ].filter(Boolean).join(' ');

    const posted = await postSnipeAudit(apiToken, asset.asset_tag, locationId, auditNote);
    const photoUploaded = await uploadAssetPhoto(apiToken, asset.id, path.join(PHOTO_DIR, photoFile),
      `Audit photo by ${userName} at ${locationName}`);

    const sap = extractSap(asset);
    const auditResult = db.prepare(`
      INSERT INTO audits (
        asset_id, asset_tag, asset_name, sap_asset_number,
        expected_location_id, expected_location_name,
        actual_location_id, actual_location_name,
        status, notes, user_name, snipeit_audit_posted
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      asset.id, asset.asset_tag, asset.name || null, sap,
      expectedId, expectedName, locationId, locationName,
      status, ['[No QR]', description, notes].filter(Boolean).join(' - '), userName, posted ? 1 : 0
    );

    Object.assign(record, {
      registered: 1,
      snipeit_asset_id: asset.id,
      snipeit_asset_tag: asset.asset_tag,
      snipeit_asset_name: asset.name || null,
      sap_asset_number: sap,
      expected_location_name: expectedName,
      audit_status: status,
      audit_id: Number(auditResult.lastInsertRowid),
      snipeit_audit_posted: posted ? 1 : 0,
      snipeit_photo_uploaded: photoUploaded ? 1 : 0
    });
  }

  try {
    const cols = Object.keys(record);
    const result = db.prepare(
      `INSERT INTO manual_assets (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`
    ).run(...cols.map(c => record[c]));
    res.json({ success: true, id: Number(result.lastInsertRowid), ...record });
  } catch (error) {
    console.error('Error saving manual asset:', error.message);
    res.status(500).json({ error: 'Failed to save record' });
  }
});

// List no-QR records (admin)
app.get('/api/manual-assets', requireAdmin, (req, res) => {
  const rows = db.prepare('SELECT * FROM manual_assets ORDER BY created_at DESC, id DESC').all();
  res.json(rows.map(row => ({ ...row, photo_url: photoUrl(row.photo_file) })));
});

// Delete a no-QR record and its photo (admin). The linked audit row (if any) is kept.
app.delete('/api/manual-assets/:id', requireAdmin, (req, res) => {
  const row = db.prepare('SELECT photo_file FROM manual_assets WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Not found' });
  db.prepare('DELETE FROM manual_assets WHERE id = ?').run(req.params.id);
  if (row.photo_file) fs.rmSync(path.join(PHOTO_DIR, path.basename(row.photo_file)), { force: true });
  res.json({ success: true });
});

// Serve a stored photo. Requires the HMAC signature from photoUrl() (or an admin session).
app.get('/api/photos/:file', (req, res) => {
  const fileName = path.basename(req.params.file);
  const sig = String(req.query.sig || '');
  const expected = photoSig(fileName);
  const validSig = sig.length === expected.length &&
    crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected));
  if (!validSig && !isAdmin(req)) return res.status(403).json({ error: 'Forbidden' });
  const filePath = path.join(PHOTO_DIR, fileName);
  if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'Not found' });
  res.setHeader('Cache-Control', 'private, max-age=86400');
  res.sendFile(filePath);
});

function manualAssetSheetRows(rows, base, includePhotoLink) {
  return rows.map(r => {
    const out = {
      'ID': r.id,
      'Asset Number': r.asset_number,
      'Description': r.description,
      'Snipe-IT': r.registered ? 'Registered' : 'Unregistered',
      'Snipe-IT Asset Tag': r.snipeit_asset_tag || '',
      'Snipe-IT Asset Name': r.snipeit_asset_name || '',
      'SAP Asset Number': r.sap_asset_number || '',
      'Expected Location': r.expected_location_name || '',
      'Found At': r.location_name || '',
      'Location Status': r.audit_status ? r.audit_status.toUpperCase() : '',
      'Notes': r.notes || '',
      'Recorded By': r.user_name || '',
      'Audit Posted to Snipe-IT': r.registered ? (r.snipeit_audit_posted ? 'Yes' : 'No') : '',
      'Photo Attached in Snipe-IT': r.registered ? (r.snipeit_photo_uploaded ? 'Yes' : 'No') : '',
      'Date': r.created_at
    };
    if (includePhotoLink) out['Photo'] = r.photo_file ? photoUrl(r.photo_file, base) : '';
    return out;
  });
}

// Turn the Photo column into clickable hyperlinks
function linkPhotoColumn(ws) {
  if (!ws['!ref']) return;
  const range = XLSX.utils.decode_range(ws['!ref']);
  let photoCol = -1;
  for (let c = range.s.c; c <= range.e.c; c++) {
    const cell = ws[XLSX.utils.encode_cell({ r: 0, c })];
    if (cell && cell.v === 'Photo') photoCol = c;
  }
  if (photoCol < 0) return;
  for (let r = 1; r <= range.e.r; r++) {
    const cell = ws[XLSX.utils.encode_cell({ r, c: photoCol })];
    if (cell && cell.v) {
      cell.l = { Target: String(cell.v), Tooltip: 'Open photo' };
      cell.v = 'Open photo';
    }
  }
}

// Delete audit record (admin only)
app.delete('/api/audits/:id', requireAdmin, (req, res) => {
  try {
    const stmt = db.prepare('DELETE FROM audits WHERE id = ?');
    stmt.run(req.params.id);
    res.json({ success: true });
  } catch (error) {
    console.error('Error deleting audit:', error.message);
    res.status(500).json({ error: 'Failed to delete audit' });
  }
});

// Serve the main app
app.get('/', (req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(path.join(WEB_DIST, 'index.html'));
});

// Serve admin dashboard
app.get('/admin', (req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(path.join(WEB_DIST, 'admin.html'));
});

app.listen(PORT, () => {
  console.log(`Snipe-IT Scan server running on http://localhost:${PORT}`);
  console.log(`Admin dashboard: http://localhost:${PORT}/admin`);
  console.log(`Snipe-IT URL: ${SNIPEIT_URL}`);
  console.log(`Admin login: password${sec.otpEnabled ? ` + ${sec.otpLength}-digit code via RelayBoss (${sec.recipients.length} recipient(s))` : ' only'}`);
  console.log(`Trust proxy: ${JSON.stringify(sec.trustProxy)}`);
});
