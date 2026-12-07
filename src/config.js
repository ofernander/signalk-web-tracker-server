/**
 * Config — read and validate environment once at startup.
 *
 * Everything else imports from here rather than touching process.env directly.
 * A tracker with no signing key must not boot, so SHARED_KEY is required and
 * startup fails fast if it is absent.
 */
'use strict';

const path = require('node:path');

function required(name) {
  const value = process.env[name];
  if (!value || value.trim() === '') {
    console.error(`FATAL: environment variable ${name} is required and was not set.`);
    process.exit(1);
  }
  return value;
}

function optionalInt(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number.parseInt(raw, 10);
  if (Number.isNaN(n)) {
    console.error(`FATAL: environment variable ${name} must be an integer, got "${raw}".`);
    process.exit(1);
  }
  return n;
}

function optionalOneOf(name, allowed, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = raw.trim();
  if (!allowed.includes(value)) {
    console.error(`FATAL: environment variable ${name} must be one of ${allowed.join(', ')}, got "${raw}".`);
    process.exit(1);
  }
  return value;
}

function optionalBool(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = raw.trim().toLowerCase();
  if (value !== 'true' && value !== 'false') {
    console.error(`FATAL: environment variable ${name} must be true or false, got "${raw}".`);
    process.exit(1);
  }
  return value === 'true';
}

function fatal(message) {
  console.error(`FATAL: ${message}`);
  process.exit(1);
}

// Name shown as the heading in the web UI, the page <title>, and link-preview
// (Open Graph) tags. Defined ahead of the config object so siteDescription can
// fall back to it.
const vesselName = process.env.VESSEL_NAME || 'SignalK-Web-Tracker';

const config = {
  // HMAC signing key shared with the boat plugin. No default — must be set.
  sharedKey: required('SHARED_KEY'),

  // Name shown as the heading in the web UI.
  vesselName,

  // Meta/Open Graph description — the sentence search engines and link
  // unfurlers (iMessage, WhatsApp, …) show under the title. Without this, Google
  // auto-generates a snippet by scraping whatever page text it finds. Override
  // with SITE_DESCRIPTION; otherwise derived from the vessel name.
  siteDescription: process.env.SITE_DESCRIPTION || `Live position tracking for ${vesselName}.`,

  // Depth units on the chart: feet, metres or fathoms. Passed to the Seamap
  // style as ?unit=, which switches depth shading, contours and soundings.
  depthUnit: optionalOneOf('DEPTH_UNIT', ['ft', 'm', 'fm'], 'ft'),

  // Port the container listens on (plain HTTP; TLS is terminated by the proxy).
  port: optionalInt('PORT', 8080),

  // Accept ingest requests whose timestamp is within this many seconds of now.
  // Defends against replay of captured requests.
  timestampWindowSec: optionalInt('TIMESTAMP_WINDOW_SEC', 300),

  // Where the sqlite database lives. Defaults to the data/ volume mount.
  dbPath: process.env.DB_PATH || path.join(__dirname, '..', 'data', 'web-tracker-server.db'),

  // Where log photos land. Sits inside the same volume mount as the db so a
  // single bind mount covers all persistent state.
  photoDir: process.env.PHOTO_DIR || path.join(__dirname, '..', 'data', 'photos'),

  // Simple in-process rate limit for the ingest endpoint (defense-in-depth on
  // top of HMAC). Max requests per window per client IP.
  ingestRateMax: optionalInt('INGEST_RATE_MAX', 60),
  ingestRateWindowSec: optionalInt('INGEST_RATE_WINDOW_SEC', 60),

  // Positions within this many meters of the last stored position are snapped
  // to it rather than stored as new coordinates — collapses stationary GPS
  // jitter so the track stays honest to real voyage movement. See ingest path
  // in db.js (ingestBatch).
  movementThresholdM: optionalInt('MOVEMENT_THRESHOLD_M', 100),

  // Guest password: when enabled, the track, logs and photos are only served to
  // a browser that has logged in (see session.js). Passwords are used exactly as
  // written — no trimming — since spaces are valid password characters.
  guestPasswordEnabled: optionalBool('GUEST_PASSWORD_ENABLED', false),
  guestPassword: process.env.GUEST_PASSWORD || '',

  // Editor login for direct edits. Empty turns the editor login off.
  editorPassword: process.env.EDITOR_PASSWORD || '',

  // Anonymous usage statistics (telemetry.js). On unless TELEMETRY=false.
  telemetry: optionalBool('TELEMETRY', true),

  // How this copy is run, for telemetry: the Dockerfile sets TRACKER_RUNTIME,
  // anything else (cPanel, plain node) is reported as node.
  runtime: process.env.TRACKER_RUNTIME === 'docker' ? 'docker' : 'node'
};

// The editor can change data, so its password has a floor; the guest password
// only grants viewing and can be anything non-empty.
const EDITOR_PASSWORD_MIN = 12;

if (config.guestPasswordEnabled && !config.guestPassword) {
  fatal('GUEST_PASSWORD_ENABLED is true but GUEST_PASSWORD is not set.');
}
if (config.editorPassword && config.editorPassword.length < EDITOR_PASSWORD_MIN) {
  fatal(`EDITOR_PASSWORD must be at least ${EDITOR_PASSWORD_MIN} characters.`);
}
// Login checks the editor password first, so a shared value would make every
// guest an editor.
if (config.guestPasswordEnabled && config.guestPassword === config.editorPassword) {
  fatal('GUEST_PASSWORD and EDITOR_PASSWORD must be different.');
}

module.exports = config;
