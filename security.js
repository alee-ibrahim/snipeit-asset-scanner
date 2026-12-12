// Security helpers for server.js: config checks, client IP, rate limits, admin sessions,
// one-time login codes and the RelayBoss sender. No external state: everything lives in memory,
// so a restart logs admins out and drops pending codes (by design).

const crypto = require('crypto');

const isProd = process.env.NODE_ENV === 'production';
const WEAK_PASSWORDS = new Set(['admin', 'admin123', 'password', 'changeme', 'change-me', 'secret', '123456', '12345678', 'letmein']);
const MIN_PASSWORD_LENGTH = 12;
const MIN_SECRET_LENGTH = 32;

function intEnv(name, fallback, min, max) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n < min || n > max) {
    throw new Error(`${name} must be a whole number between ${min} and ${max}`);
  }
  return n;
}

function boolEnv(name) {
  return /^(1|true|yes|on)$/i.test(process.env[name] || '');
}

// Express "trust proxy" setting from TRUST_PROXY: unset = off; "true"/"false"; a hop count;
// or a comma list of addresses/subnets/presets ("loopback", "uniquelocal", "10.0.0.0/8").
function parseTrustProxy(raw) {
  if (raw === undefined || raw.trim() === '') return false;
  const v = raw.trim();
  if (/^(true|false)$/i.test(v)) return v.toLowerCase() === 'true';
  if (/^\d+$/.test(v)) return Number(v);
  return v.split(',').map(s => s.trim()).filter(Boolean);
}

function parseRecipients(raw) {
  return String(raw || '')
    .split(/[,;\n]/)
    .map(s => s.trim())
    .filter(Boolean)
    .map(s => (s.includes('@') ? { email: s } : { phone: s }));
}

function maskRecipient(r) {
  if (r.email) {
    const [user, domain] = r.email.split('@');
    return `${user.slice(0, 1)}***@${domain}`;
  }
  const digits = r.phone.replace(/\D/g, '');
  return `***${digits.slice(-3)}`;
}

// Read and validate the configuration. Exits the process on settings that are unsafe in production.
function loadSecurityConfig() {
  const errors = [];
  const warnings = [];

  const adminPassword = process.env.ADMIN_PASSWORD || '';
  if (!adminPassword) {
    (isProd ? errors : warnings).push('ADMIN_PASSWORD is not set: the admin dashboard is disabled.');
  } else if (WEAK_PASSWORDS.has(adminPassword.toLowerCase()) || adminPassword.length < MIN_PASSWORD_LENGTH) {
    (isProd ? errors : warnings).push(
      `ADMIN_PASSWORD is a default or shorter than ${MIN_PASSWORD_LENGTH} characters. Use a long random password.`);
  }

  let sessionSecret = process.env.SESSION_SECRET || '';
  if (!sessionSecret || sessionSecret.length < MIN_SECRET_LENGTH) {
    if (isProd) {
      errors.push(`SESSION_SECRET must be set to at least ${MIN_SECRET_LENGTH} random characters (e.g. \`openssl rand -hex 32\`).`);
    } else {
      warnings.push('SESSION_SECRET is not set: using a random one, so sessions and photo links reset on restart.');
      sessionSecret = crypto.randomBytes(32).toString('hex');
    }
  }

  const relaybossUrl = (process.env.RELAYBOSS_URL || '').replace(/\/+$/, '');
  const relaybossKey = process.env.RELAYBOSS_API_KEY || '';
  const recipients = parseRecipients(process.env.ADMIN_OTP_RECIPIENTS);
  const anyOtp = relaybossUrl || relaybossKey || recipients.length;
  const otpEnabled = Boolean(relaybossUrl && relaybossKey && recipients.length);
  const otpRequired = boolEnv('ADMIN_OTP_REQUIRED');
  if (anyOtp && !otpEnabled) {
    errors.push('Admin login codes are half configured: set RELAYBOSS_URL, RELAYBOSS_API_KEY and ADMIN_OTP_RECIPIENTS together.');
  } else if (!otpEnabled) {
    (otpRequired ? errors : warnings).push(
      'RelayBoss is not configured (RELAYBOSS_URL, RELAYBOSS_API_KEY, ADMIN_OTP_RECIPIENTS): admin login is password only.');
  }
  if (relaybossUrl && !/^https?:\/\//i.test(relaybossUrl)) errors.push('RELAYBOSS_URL must start with http:// or https://');

  let cfg;
  try {
    cfg = {
      adminPassword,
      otpEnabled,
      relaybossUrl,
      relaybossKey,
      recipients,
      appName: process.env.APP_NAME || 'Asset Audit',
      otpLength: intEnv('OTP_LENGTH', 6, 6, 8),
      otpTtlMs: intEnv('OTP_TTL_SECONDS', 300, 60, 900) * 1000,
      otpMaxAttempts: intEnv('OTP_MAX_ATTEMPTS', 5, 1, 10),
      sessionTtlMs: intEnv('ADMIN_SESSION_TTL_MINUTES', 120, 5, 1440) * 60 * 1000,
      cookieSecure: boolEnv('COOKIE_SECURE'),
      trustProxy: parseTrustProxy(process.env.TRUST_PROXY),
      corsOrigins: String(process.env.CORS_ORIGINS || '').split(',').map(s => s.trim().replace(/\/+$/, '')).filter(Boolean),
      apiPerMinute: intEnv('RATE_LIMIT_API_PER_MINUTE', 300, 10, 100000),
      loginPer15Min: intEnv('RATE_LIMIT_LOGIN_PER_15_MIN', 10, 3, 1000),
      // Separate keys derived from SESSION_SECRET (never from the admin password)
      sessionKey: crypto.createHmac('sha256', sessionSecret).update('admin-session').digest(),
      photoKey: crypto.createHmac('sha256', sessionSecret).update('photo-link').digest(),
      otpKey: crypto.createHmac('sha256', sessionSecret).update('login-code').digest()
    };
  } catch (e) {
    errors.push(e.message);
  }

  for (const w of warnings) console.warn(`WARNING: ${w}`);
  if (errors.length) {
    for (const e of errors) console.error(`CONFIG ERROR: ${e}`);
    console.error('Refusing to start. See README "Configuration".');
    process.exit(1);
  }
  return cfg;
}

// Constant-time string compare (hash first so lengths never leak)
function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

// Client IP: Express resolves X-Forwarded-For per "trust proxy". CF-Connecting-IP is used only when the
// direct peer is itself trusted, so nobody can spoof it by talking to the port directly.
function clientIp(req) {
  const trust = req.app.get('trust proxy fn');
  const peer = req.socket.remoteAddress || '';
  const cf = req.headers['cf-connecting-ip'];
  if (cf && typeof cf === 'string' && trust && trust(peer, 0)) return cf.trim();
  return req.ip || peer;
}

// Fixed-window counter per key. Returns an Express middleware; also usable directly via hit().
function createLimiter({ windowMs, max, name, keyFn = clientIp }) {
  const hits = new Map();
  const timer = setInterval(() => {
    const now = Date.now();
    for (const [k, v] of hits) if (v.reset <= now) hits.delete(k);
  }, 60 * 1000);
  timer.unref();

  function hit(key) {
    const now = Date.now();
    let entry = hits.get(key);
    if (!entry || entry.reset <= now) {
      entry = { count: 0, reset: now + windowMs };
      hits.set(key, entry);
    }
    entry.count += 1;
    return { allowed: entry.count <= max, retryAfter: Math.ceil((entry.reset - now) / 1000), remaining: Math.max(0, max - entry.count) };
  }

  function middleware(req, res, next) {
    const r = hit(`${name}:${keyFn(req)}`);
    res.setHeader('RateLimit-Policy', `${max};w=${Math.round(windowMs / 1000)}`);
    res.setHeader('RateLimit', `limit=${max}, remaining=${r.remaining}, reset=${r.retryAfter}`);
    if (!r.allowed) {
      res.setHeader('Retry-After', String(r.retryAfter));
      return res.status(429).json({ error: 'Too many requests. Try again later.', retry_after: r.retryAfter });
    }
    next();
  }
  middleware.hit = hit;
  return middleware;
}

// Failed admin logins per IP: after 5 failures the IP is locked out, 1 minute doubling per further
// failure up to 1 hour. A successful login clears it.
function createLockout({ freeFailures = 5, baseMs = 60 * 1000, maxMs = 60 * 60 * 1000 } = {}) {
  const state = new Map();
  const timer = setInterval(() => {
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    for (const [k, v] of state) if (v.last < cutoff) state.delete(k);
  }, 10 * 60 * 1000);
  timer.unref();

  return {
    lockedFor(ip) {
      const s = state.get(ip);
      if (!s || s.until <= Date.now()) return 0;
      return Math.ceil((s.until - Date.now()) / 1000);
    },
    fail(ip) {
      const s = state.get(ip) || { fails: 0, until: 0, last: 0 };
      s.fails += 1;
      s.last = Date.now();
      if (s.fails >= freeFailures) {
        s.until = Date.now() + Math.min(maxMs, baseMs * 2 ** (s.fails - freeFailures));
      }
      state.set(ip, s);
    },
    clear(ip) {
      state.delete(ip);
    }
  };
}

// ---- Admin sessions: HMAC-signed token in an httpOnly cookie ----

const COOKIE_NAME = 'admin_session';
const b64 = buf => Buffer.from(buf).toString('base64url');

function createSessions(cfg) {
  const revoked = new Map(); // jti -> exp
  const timer = setInterval(() => {
    const now = Date.now();
    for (const [k, exp] of revoked) if (exp <= now) revoked.delete(k);
  }, 10 * 60 * 1000);
  timer.unref();

  const sign = payload => b64(crypto.createHmac('sha256', cfg.sessionKey).update(payload).digest());

  function issue() {
    const now = Date.now();
    const payload = b64(JSON.stringify({ sub: 'admin', iat: now, exp: now + cfg.sessionTtlMs, jti: crypto.randomUUID() }));
    return `${payload}.${sign(payload)}`;
  }

  function verify(token) {
    if (!token || typeof token !== 'string') return null;
    const [payload, sig] = token.split('.');
    if (!payload || !sig) return null;
    const expected = sign(payload);
    if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
    try {
      const data = JSON.parse(Buffer.from(payload, 'base64url').toString());
      if (data.sub !== 'admin' || typeof data.exp !== 'number' || data.exp <= Date.now()) return null;
      if (revoked.has(data.jti)) return null;
      return data;
    } catch {
      return null;
    }
  }

  function readCookie(req) {
    const header = req.headers.cookie || '';
    for (const part of header.split(';')) {
      const i = part.indexOf('=');
      if (i > 0 && part.slice(0, i).trim() === COOKIE_NAME) return decodeURIComponent(part.slice(i + 1).trim());
    }
    return null;
  }

  function cookieAttrs(req, maxAgeSec) {
    const secure = cfg.cookieSecure || req.secure;
    return `Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSec}${secure ? '; Secure' : ''}`;
  }

  return {
    current(req) {
      return verify(readCookie(req));
    },
    start(req, res) {
      res.append('Set-Cookie', `${COOKIE_NAME}=${issue()}; ${cookieAttrs(req, Math.floor(cfg.sessionTtlMs / 1000))}`);
    },
    end(req, res) {
      const data = verify(readCookie(req));
      if (data) revoked.set(data.jti, data.exp);
      res.append('Set-Cookie', `${COOKIE_NAME}=; ${cookieAttrs(req, 0)}`);
    }
  };
}

// ---- One-time login codes ----

const MAX_PENDING_CHALLENGES = 50;

function createOtp(cfg) {
  const challenges = new Map(); // id -> { hash, exp, attempts }
  const timer = setInterval(() => {
    const now = Date.now();
    for (const [k, v] of challenges) if (v.exp <= now) challenges.delete(k);
  }, 60 * 1000);
  timer.unref();

  const hashCode = (id, code) => crypto.createHmac('sha256', cfg.otpKey).update(`${id}:${code}`).digest();

  return {
    create() {
      if (challenges.size >= MAX_PENDING_CHALLENGES) {
        // Drop the oldest pending challenge
        challenges.delete(challenges.keys().next().value);
      }
      const id = crypto.randomBytes(32).toString('base64url');
      const code = String(crypto.randomInt(0, 10 ** cfg.otpLength)).padStart(cfg.otpLength, '0');
      challenges.set(id, { hash: hashCode(id, code), exp: Date.now() + cfg.otpTtlMs, attempts: 0 });
      return { id, code };
    },
    discard(id) {
      challenges.delete(id);
    },
    // 'ok' | 'invalid' | 'expired' (unknown, expired, used or out of attempts)
    check(id, code) {
      const c = typeof id === 'string' ? challenges.get(id) : undefined;
      if (!c || c.exp <= Date.now()) {
        if (c) challenges.delete(id);
        return 'expired';
      }
      c.attempts += 1;
      const ok = typeof code === 'string' && /^\d+$/.test(code) &&
        crypto.timingSafeEqual(c.hash, hashCode(id, code));
      if (ok) {
        challenges.delete(id); // single use
        return 'ok';
      }
      if (c.attempts >= cfg.otpMaxAttempts) challenges.delete(id);
      return 'invalid';
    }
  };
}

// Send the code to every recipient through RelayBoss (POST /v1/messages). Phones go WhatsApp first with
// SMS fallback ("auto"), emails by email. Resolves to the masked recipients that accepted the message.
async function sendLoginCode(cfg, code, ip) {
  const minutes = Math.round(cfg.otpTtlMs / 60000);
  const text = `${code} is your ${cfg.appName} admin login code. It expires in ${minutes} minutes. ` +
    `Requested from ${ip}. If this wasn't you, change the admin password.`;
  const results = await Promise.all(cfg.recipients.map(async (to) => {
    try {
      const res = await fetch(`${cfg.relaybossUrl}/v1/messages`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${cfg.relaybossKey}`,
          'Content-Type': 'application/json',
          'Accept': 'application/json'
        },
        body: JSON.stringify({
          to,
          content: { subject: `${cfg.appName} admin login code`, text, sms: `${code} is your ${cfg.appName} login code (${minutes} min).` },
          channels: 'auto'
        }),
        signal: AbortSignal.timeout(10000)
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        console.error(`RelayBoss refused the login code for ${maskRecipient(to)}: ${res.status} ${body.code || ''} ${body.detail || body.title || ''}`);
        return null;
      }
      return maskRecipient(to);
    } catch (e) {
      console.error(`RelayBoss unreachable for ${maskRecipient(to)}: ${e.cause?.code || e.message}`);
      return null;
    }
  }));
  return results.filter(Boolean);
}

module.exports = {
  isProd,
  loadSecurityConfig,
  safeEqual,
  clientIp,
  createLimiter,
  createLockout,
  createSessions,
  createOtp,
  sendLoginCode
};
