/**
 * Server — express wiring and startup.
 *
 * Route layout:
 *   POST /api/ingest      authenticated write path for track points (raw body for HMAC)
 *   POST /api/ingest/log  authenticated write path for logs + photos (raw body for HMAC)
 *   GET  /api/session     who the browser is logged in as (session.js)
 *   POST /api/login       password -> signed session cookie
 *   POST /api/logout      clears the session cookie
 *   POST /api/edit/*      direct edits, editor login only (edit.js)
 *   GET  /api/track       read-only JSON for the map (guest-gated when enabled)
 *   GET  /photos/*        log photos, served off disk (guest-gated when enabled)
 *   GET  /*               static map UI from public/
 *
 * The ingest route needs the EXACT request bytes to verify the HMAC, so it uses
 * a raw body parser that stashes the buffer on req.rawBody. The rest of the app
 * uses normal JSON parsing. TLS is terminated by the reverse proxy in front of
 * this container; here we listen plain HTTP.
 */
'use strict';

const express = require('express');
const path = require('node:path');
const fs = require('node:fs');

const config = require('./config');
const db = require('./db');
const ingestHandler = require('./ingest');
const makeLogHandler = require('./ingestLog');
const trackHandler = require('./api');
const session = require('./session');
const edit = require('./edit');
const telemetry = require('./telemetry');

/** Escape a string for safe interpolation into HTML text and attribute values. */
function escapeHtml(s) {
  return String(s)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/**
 * Read public/index.html once and substitute the {{VESSEL_NAME}},
 * {{SITE_DESCRIPTION}} and {{DEPTH_UNIT}} tokens from config. Done at startup
 * (all are fixed for the process lifetime) so the entry page carries the real
 * vessel name in its <title> and og: tags — link unfurlers and search crawlers
 * read those static tags and never run app.js.
 */
function renderIndex() {
  const file = path.join(__dirname, '..', 'public', 'index.html');
  const raw = fs.readFileSync(file, 'utf8');
  // Behind a guest password the page shell is still public, so it must not
  // name the vessel. app.js fills in the real name from api/track after login.
  const title = config.guestPasswordEnabled ? 'Vessel tracker' : config.vesselName;
  const description = config.guestPasswordEnabled ? 'Private vessel tracker.' : config.siteDescription;
  return raw
    .replaceAll('{{VESSEL_NAME}}', escapeHtml(title))
    .replaceAll('{{SITE_DESCRIPTION}}', escapeHtml(description))
    .replaceAll('{{DEPTH_UNIT}}', escapeHtml(config.depthUnit));
}

function start() {
  db.init();

  const app = express();
  const indexHtml = renderIndex();

  // Trust the reverse proxy so req.ip reflects the real client, not the proxy.
  app.set('trust proxy', true);

  // Ingest: capture the raw body as a string for HMAC verification. We do NOT
  // json-parse here — ingest.js parses the already-verified raw body itself.
  app.post(
    '/api/ingest',
    express.raw({ type: '*/*', limit: '5mb' }),
    (req, res, next) => {
      req.rawBody = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '';
      next();
    },
    ingestHandler
  );

  // Log ingest: same raw-body treatment as track ingest. Photos ride along
  // base64'd inside the JSON, so the limit has to cover the boat's 3.5MB photo
  // cap plus ~33% encoding overhead.
  app.post(
    '/api/ingest/log',
    express.raw({ type: '*/*', limit: '5mb' }),
    (req, res, next) => {
      req.rawBody = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '';
      next();
    },
    makeLogHandler(ingestHandler.rateLimited)
  );

  // Browser logins (guest password, editor). JSON only, and requireFetch blocks
  // cross-site form posts.
  app.get('/api/session', session.session);
  app.post('/api/login', express.json({ limit: '1kb' }), session.requireFetch, session.login);
  app.post('/api/logout', express.json({ limit: '1kb' }), session.requireFetch, session.logout);

  // Direct edits (edit.js): the editor's way into the same storage the boat
  // writes through. The 5mb limit covers new photos, base64'd like the boat's.
  const editJson = express.json({ limit: '5mb' });
  const editGuards = [editJson, session.requireFetch, session.requireEditor];
  app.post('/api/edit/log', ...editGuards, edit.saveLog);
  app.post('/api/edit/log/delete', ...editGuards, edit.deleteLog);
  app.post('/api/edit/points/delete', ...editGuards, edit.deletePoints);
  app.post('/api/edit/points/add', ...editGuards, edit.addPoints);

  // Read-only track data. Public unless the guest password is on.
  app.get('/api/track', session.requireViewer, trackHandler);

  // Log photos, gated like the track. Immutable once written — a filename is
  // derived from the log uuid and its sequence, so the same name always means
  // the same image. Behind the guest password they must not land in a shared
  // cache, so express.static's public Cache-Control is replaced with
  // requireViewer's private one.
  app.use('/photos', session.requireViewer, express.static(config.photoDir, {
    ...(config.guestPasswordEnabled
      ? { cacheControl: false }
      : { maxAge: '30d', immutable: true }),
    fallthrough: false
  }));

  // Entry page: served from the pre-rendered HTML so the vessel name is baked
  // into <title> and the og: tags. Registered before express.static, which is
  // told not to serve its own (raw, un-substituted) index.html.
  app.get(['/', '/index.html'], (req, res) => {
    res.type('html').send(indexHtml);
  });

  // Static map UI (assets only — index handled above).
  app.use(express.static(path.join(__dirname, '..', 'public'), { index: false }));

  // Basic health check for the proxy / container orchestration.
  app.get('/healthz', (req, res) => res.json({ ok: true, points: db.getCount() }));

  const server = app.listen(config.port, () => {
    console.log(`[server] listening on :${config.port}`);
  });

  const usageStats = telemetry.start();

  // Graceful shutdown so the sqlite handle closes cleanly.
  function shutdown(signal) {
    console.log(`[server] ${signal} received, shutting down`);
    usageStats.stop();
    server.close(() => {
      db.close();
      process.exit(0);
    });
  }
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

start();
