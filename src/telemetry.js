/**
 * Telemetry — anonymous usage statistics, sent to Thoth by thoth-client.cjs.
 *
 * About a minute after start, then once a day, it reports this copy's version,
 * how it runs, and a few low-cardinality facts about how it is set up. Never the
 * vessel name, positions, logs, photos or any key. TELEMETRY=false turns it off.
 *
 * thoth-client.cjs is copied verbatim from the Thoth repo and must not be edited.
 * It swallows every error and its timer never keeps the process alive, so the
 * app never waits on telemetry or sees it fail.
 */
'use strict';

const path = require('node:path');
const config = require('./config');
const db = require('./db');
const thoth = require('./thoth-client.cjs');
const pkg = require('../package.json');

// Registered in Thoth's admin. Permanent: a new ID starts a new, empty card.
const APP_ID = 'ofernander/signalk-web-tracker-server';

// Ranges rather than exact counts: the dashboard tallies installs per value,
// and an exact count would be different for every install.
function pointsRange(n) {
  if (n === 0) return '0';
  if (n < 1000) return '1-999';
  if (n < 10000) return '1k-10k';
  if (n < 100000) return '10k-100k';
  return '100k+';
}

function logsRange(n) {
  if (n === 0) return '0';
  if (n < 10) return '1-9';
  if (n < 100) return '10-99';
  return '100+';
}

/** The app-specific fields, read fresh at every ping. */
function usage() {
  const custom = {
    guestPassword: config.guestPasswordEnabled,
    editorEnabled: Boolean(config.editorPassword),
    depthUnit: config.depthUnit
  };
  // Leave the counts out rather than lose the whole ping if the db can't answer.
  try {
    custom.trackPoints = pointsRange(db.getCount());
    custom.logs = logsRange(db.getLogCount());
  } catch { /* omitted from this ping */ }
  return custom;
}

/** Start telemetry. Returns a handle whose stop() ends it; never throws. */
function start() {
  try {
    return thoth.start({
      app: APP_ID,
      version: pkg.version,
      // Beside the database, so the ID lives on the same persistent volume and
      // survives container recreates and image updates.
      dataDir: path.resolve(path.dirname(config.dbPath)),
      enabled: config.telemetry,
      core: { runtime: config.runtime },
      custom: usage,
      debug: message => console.log(`[telemetry] ${message}`)
    });
  } catch (error) {
    console.log(`[telemetry] not started: ${error.message}`);
    return { stop() {} };
  }
}

module.exports = { start, APP_ID };
