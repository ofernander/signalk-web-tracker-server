'use strict';

// Session cookie, login and gate behaviour. Run with `npm test`.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

// config.js reads the environment at require time.
process.env.SHARED_KEY = 'test-shared-key';
process.env.GUEST_PASSWORD_ENABLED = 'true';
process.env.GUEST_PASSWORD = 'guest-pass';
process.env.EDITOR_PASSWORD = 'editor-password-long';

const config = require('../src/config');
const session = require('../src/session');

const now = () => Math.floor(Date.now() / 1000);

function fakeReq({ cookie, headers = {}, body, ip = '10.0.0.1', json = true } = {}) {
  const all = { ...headers };
  if (cookie) all.Cookie = `${session.COOKIE}=${cookie}`;
  return {
    ip,
    body,
    secure: false,
    get: (name) => all[name],
    is: (type) => (json && type === 'application/json' ? type : false)
  };
}

function fakeRes() {
  const res = { statusCode: 200, headers: {}, cookies: {}, body: undefined, ended: false };
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (b) => { res.body = b; return res; };
  res.end = () => { res.ended = true; return res; };
  res.set = (k, v) => { res.headers[k] = v; return res; };
  res.cookie = (name, value, opts) => { res.cookies[name] = { value, opts }; return res; };
  res.clearCookie = (name) => { res.cookies[name] = { value: '', cleared: true }; return res; };
  return res;
}

test('a signed cookie round-trips to its role', () => {
  assert.equal(session.verify(session.sign('guest', now() + 60)), 'guest');
  assert.equal(session.verify(session.sign('editor', now() + 60)), 'editor');
});

test('a tampered role is rejected', () => {
  const [, sig] = session.sign('guest', now() + 60).split('.');
  const forged = Buffer.from(JSON.stringify({ r: 'editor', e: now() + 60 })).toString('base64url');
  assert.equal(session.verify(`${forged}.${sig}`), null);
});

test('expired, malformed and unknown-role cookies are rejected', () => {
  assert.equal(session.verify(session.sign('guest', now() - 1)), null);
  assert.equal(session.verify('not-a-cookie'), null);
  assert.equal(session.verify('a.b.c'), null);
  assert.equal(session.verify(undefined), null);
  assert.equal(session.verify(session.sign('admin', now() + 60)), null);
});

test('changing a password invalidates that role only', () => {
  const guest = session.sign('guest', now() + 60);
  const editor = session.sign('editor', now() + 60);
  const original = config.guestPassword;
  config.guestPassword = 'a-new-guest-pass';
  try {
    assert.equal(session.verify(guest), null);
    assert.equal(session.verify(editor), 'editor');
  } finally {
    config.guestPassword = original;
  }
});

test('disabling a role retires its cookies', () => {
  const guest = session.sign('guest', now() + 60);
  config.guestPasswordEnabled = false;
  try {
    assert.equal(session.verify(guest), null);
  } finally {
    config.guestPasswordEnabled = true;
  }
});

test('the password decides the role', () => {
  assert.equal(session.matchRole('editor-password-long'), 'editor');
  assert.equal(session.matchRole('guest-pass'), 'guest');
  assert.equal(session.matchRole('wrong'), null);
  assert.equal(session.matchRole(''), null);
});

test('the guest password does not log in while the gate is off', () => {
  config.guestPasswordEnabled = false;
  try {
    assert.equal(session.matchRole('guest-pass'), null);
  } finally {
    config.guestPasswordEnabled = true;
  }
});

test('login sets an HttpOnly, SameSite=Strict cookie for the matched role', () => {
  const res = fakeRes();
  session.login(fakeReq({ body: { password: 'guest-pass' }, ip: '10.0.0.2' }), res);
  assert.equal(res.statusCode, 204);
  const set = res.cookies[session.COOKIE];
  assert.equal(session.verify(set.value), 'guest');
  assert.equal(set.opts.httpOnly, true);
  assert.equal(set.opts.sameSite, 'strict');
});

test('repeated failures lock the IP out, even for the right password', () => {
  const ip = '10.0.0.3';
  for (let i = 0; i < session.LOCKOUT_MAX; i++) {
    const res = fakeRes();
    session.login(fakeReq({ body: { password: 'nope' }, ip }), res);
    assert.equal(res.statusCode, 401);
  }
  const res = fakeRes();
  session.login(fakeReq({ body: { password: 'guest-pass' }, ip }), res);
  assert.equal(res.statusCode, 429);
  assert.equal(res.cookies[session.COOKIE], undefined);

  // Another IP is unaffected.
  const other = fakeRes();
  session.login(fakeReq({ body: { password: 'guest-pass' }, ip: '10.0.0.4' }), other);
  assert.equal(other.statusCode, 204);
});

test('the viewer gate: 401 without a session, private with one, open when off', () => {
  let res = fakeRes();
  let passed = false;
  session.requireViewer(fakeReq(), res, () => { passed = true; });
  assert.equal(passed, false);
  assert.equal(res.statusCode, 401);

  res = fakeRes();
  passed = false;
  session.requireViewer(fakeReq({ cookie: session.sign('guest', now() + 60) }), res, () => { passed = true; });
  assert.equal(passed, true);
  assert.equal(res.headers['Cache-Control'], 'private, no-store');

  config.guestPasswordEnabled = false;
  try {
    res = fakeRes();
    passed = false;
    session.requireViewer(fakeReq(), res, () => { passed = true; });
    assert.equal(passed, true);
  } finally {
    config.guestPasswordEnabled = true;
  }
});

test('requireFetch blocks requests a cross-site form could send', () => {
  let res = fakeRes();
  let passed = false;
  session.requireFetch(fakeReq({ json: false }), res, () => { passed = true; });
  assert.equal(passed, false);
  assert.equal(res.statusCode, 403);

  res = fakeRes();
  session.requireFetch(fakeReq({ headers: { 'X-Requested-With': 'fetch' }, json: false }), res, () => { passed = true; });
  assert.equal(passed, false);

  res = fakeRes();
  session.requireFetch(fakeReq({ headers: { 'X-Requested-With': 'fetch' } }), res, () => { passed = true; });
  assert.equal(passed, true);
});

// Startup validation runs in a child process, since config.js exits on error.
function loadConfig(env) {
  return spawnSync(process.execPath, ['-e', "require('./src/config')"], {
    cwd: path.join(__dirname, '..'),
    env: { PATH: process.env.PATH, SHARED_KEY: 'k', ...env },
    encoding: 'utf8'
  });
}

test('config refuses unsafe password settings', () => {
  assert.equal(loadConfig({}).status, 0);
  assert.equal(loadConfig({ GUEST_PASSWORD_ENABLED: 'true' }).status, 1);
  assert.equal(loadConfig({ GUEST_PASSWORD_ENABLED: 'yes', GUEST_PASSWORD: 'x' }).status, 1);
  assert.equal(loadConfig({ EDITOR_PASSWORD: 'short' }).status, 1);
  assert.equal(loadConfig({
    GUEST_PASSWORD_ENABLED: 'true',
    GUEST_PASSWORD: 'same-password-123',
    EDITOR_PASSWORD: 'same-password-123'
  }).status, 1);
  assert.equal(loadConfig({
    GUEST_PASSWORD_ENABLED: 'true',
    GUEST_PASSWORD: 'g',
    EDITOR_PASSWORD: 'editor-password-long'
  }).status, 0);
});
