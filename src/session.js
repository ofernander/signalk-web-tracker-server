/**
 * Session — browser logins for the guest password and the editor.
 *
 * The boat authenticates with HMAC (auth.js); a browser can't, since anything
 * shipped to a browser is readable by whoever loads the page. So a person logs
 * in once with a password and gets a signed cookie:
 *
 *   swt_session = base64url({"r": role, "e": expiry}) . base64url(signature)
 *   signature   = HMAC-SHA256(roleKey, payload)
 *   roleKey     = HMAC-SHA256(SHARED_KEY, "session:<role>:<that role's password>")
 *
 * The cookie carries no password, and nothing is stored server-side. Folding the
 * role's password into its key means changing a password invalidates every
 * cookie issued for that role — that is the revocation mechanism.
 *
 * Roles: 'editor' can do everything 'guest' can. A role only counts while it is
 * enabled in config, so turning the guest password off (or clearing the editor
 * password) retires its cookies too.
 */
'use strict';

const crypto = require('node:crypto');
const config = require('./config');

const COOKIE = 'swt_session';

// How long a login lasts. The editor can change data, so it re-authenticates
// more often.
const TTL_SEC = {
  guest: 30 * 24 * 60 * 60,
  editor: 7 * 24 * 60 * 60
};

// Failed logins per IP before a lockout, and the window both are measured in.
const LOCKOUT_MAX = 5;
const LOCKOUT_WINDOW_SEC = 15 * 60;

function nowSec() {
  return Math.floor(Date.now() / 1000);
}

function roleEnabled(role) {
  if (role === 'editor') return config.editorPassword !== '';
  if (role === 'guest') return config.guestPasswordEnabled;
  return false;
}

function passwordFor(role) {
  return role === 'editor' ? config.editorPassword : config.guestPassword;
}

// Derived per call rather than cached, so it always reflects the current
// password (cheap — one HMAC).
function roleKey(role) {
  return crypto
    .createHmac('sha256', config.sharedKey)
    .update(`session:${role}:${passwordFor(role)}`)
    .digest();
}

function signature(role, payload) {
  return crypto.createHmac('sha256', roleKey(role)).update(payload).digest('base64url');
}

/** Build a cookie value for a role, valid until `exp` (epoch seconds). */
function sign(role, exp) {
  const payload = Buffer.from(JSON.stringify({ r: role, e: exp })).toString('base64url');
  return `${payload}.${signature(role, payload)}`;
}

/**
 * Check a cookie value. Returns the role it grants, or null if it is malformed,
 * tampered with, expired, signed with an old password, or for a disabled role.
 */
function verify(value) {
  if (typeof value !== 'string') return null;
  const parts = value.split('.');
  if (parts.length !== 2) return null;
  const [payload, sig] = parts;

  let data;
  try {
    data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!data || typeof data.r !== 'string' || typeof data.e !== 'number') return null;
  if (!roleEnabled(data.r)) return null;
  if (data.e <= nowSec()) return null;

  const expected = Buffer.from(signature(data.r, payload));
  const provided = Buffer.from(sig);
  if (provided.length !== expected.length) return null;
  if (!crypto.timingSafeEqual(provided, expected)) return null;

  return data.r;
}

/** Constant-time string compare: hash both sides so lengths always match. */
function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

/**
 * Which role a password unlocks, or null. The editor is checked first; both
 * comparisons always run so the response time doesn't hint at which matched.
 */
function matchRole(password) {
  const editor = roleEnabled('editor') && safeEqual(password, config.editorPassword);
  const guest = roleEnabled('guest') && safeEqual(password, config.guestPassword);
  if (editor) return 'editor';
  if (guest) return 'guest';
  return null;
}

function readCookie(req) {
  const header = req.get('Cookie');
  if (!header) return null;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === COOKIE) return part.slice(eq + 1).trim();
  }
  return null;
}

/** The role the request's cookie grants, or null. */
function getRole(req) {
  return verify(readCookie(req));
}

function cookieOptions(req) {
  // Secure whenever the request arrived over HTTPS (req.secure honours the
  // proxy's X-Forwarded-Proto via 'trust proxy'). Plain-http localhost in dev
  // gets no Secure flag, or the browser would refuse to send it back.
  return { httpOnly: true, sameSite: 'strict', secure: req.secure, path: '/' };
}

// --- lockout ---
// Its own counter, separate from the ingest rate limit, so failed logins can't
// eat into the boat's budget (or the other way round).
const failures = new Map(); // ip -> { count, windowStart (sec) }

function lockedOut(ip) {
  const entry = failures.get(ip);
  return Boolean(entry) && entry.count >= LOCKOUT_MAX &&
    nowSec() - entry.windowStart < LOCKOUT_WINDOW_SEC;
}

function recordFailure(ip) {
  const now = nowSec();
  const entry = failures.get(ip);
  if (!entry || now - entry.windowStart >= LOCKOUT_WINDOW_SEC) {
    failures.set(ip, { count: 1, windowStart: now });
  } else {
    entry.count++;
  }
}

setInterval(() => {
  const now = nowSec();
  for (const [ip, entry] of failures) {
    if (now - entry.windowStart >= LOCKOUT_WINDOW_SEC) failures.delete(ip);
  }
}, 60 * 1000).unref();

function clientIp(req) {
  return req.ip || req.socket?.remoteAddress || 'unknown';
}

// --- middleware ---

/**
 * Gate for viewer data (track, logs, photos). Open to everyone while the guest
 * password is off; otherwise any logged-in role. Marks gated responses private
 * so a shared cache (a CDN in front of the proxy) never serves them onward.
 */
function requireViewer(req, res, next) {
  if (!config.guestPasswordEnabled) return next();
  if (!getRole(req)) return res.status(401).json({ error: 'login required' });
  res.set('Cache-Control', 'private, no-store');
  next();
}

/** Gate for direct edits: the editor only. 401 when logged out, 403 for a guest. */
function requireEditor(req, res, next) {
  const role = getRole(req);
  if (!role) return res.status(401).json({ error: 'login required' });
  if (role !== 'editor') return res.status(403).json({ error: 'editor only' });
  next();
}

/**
 * Cross-site request guard for state-changing browser routes. A form on another
 * site can't set a custom header or send application/json, so requiring both
 * means only our own page's fetch() gets through. Belt and braces with the
 * SameSite=Strict cookie.
 */
function requireFetch(req, res, next) {
  if (req.get('X-Requested-With') !== 'fetch' || !req.is('application/json')) {
    return res.status(403).json({ error: 'forbidden' });
  }
  next();
}

// --- routes ---

/** POST api/login  { password } -> 204 + cookie | 401 | 429 */
function login(req, res) {
  const ip = clientIp(req);
  if (lockedOut(ip)) {
    return res.status(429).json({ error: 'too many attempts' });
  }

  const password = req.body && typeof req.body.password === 'string' ? req.body.password : '';
  const role = password ? matchRole(password) : null;
  if (!role) {
    recordFailure(ip);
    // Never log the attempted password.
    console.warn(`[session] failed login from ${ip}`);
    return res.status(401).json({ error: 'invalid password' });
  }

  failures.delete(ip);
  res.cookie(COOKIE, sign(role, nowSec() + TTL_SEC[role]), {
    ...cookieOptions(req),
    maxAge: TTL_SEC[role] * 1000
  });
  console.log(`[session] ${role} login from ${ip}`);
  return res.status(204).end();
}

/** POST api/logout -> 204, cookie cleared */
function logout(req, res) {
  res.clearCookie(COOKIE, cookieOptions(req));
  return res.status(204).end();
}

/** GET api/session -> what the page needs to decide on the login popup */
function session(req, res) {
  res.set('Cache-Control', 'no-store');
  res.json({
    role: getRole(req),
    guestRequired: config.guestPasswordEnabled,
    editorEnabled: roleEnabled('editor')
  });
}

module.exports = {
  requireViewer, requireEditor, requireFetch, login, logout, session,
  // Exposed for tests.
  sign, verify, matchRole, COOKIE, LOCKOUT_MAX
};
