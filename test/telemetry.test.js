'use strict';

// telemetry.js builds the options for the Thoth client. The real client never
// runs here: its start() is replaced on the module object, which Node's module
// cache hands to telemetry.js as well.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'swt-telemetry-'));
process.env.SHARED_KEY = 'test-shared-key';
process.env.DB_PATH = path.join(tmp, 'test.db');
process.env.PHOTO_DIR = path.join(tmp, 'photos');
process.env.EDITOR_PASSWORD = 'editor-password-long';
delete process.env.TELEMETRY;
delete process.env.TRACKER_RUNTIME;

const thoth = require('../src/thoth-client.cjs');
const calls = [];
thoth.start = (options) => {
  calls.push(options);
  return { stop() {} };
};

const db = require('../src/db');
const telemetry = require('../src/telemetry');
const pkg = require('../package.json');

db.init();
test.after(() => {
  db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('reports the registered app ID, the package version and a data folder beside the database', () => {
  telemetry.start();
  const options = calls.at(-1);
  assert.equal(options.app, 'ofernander/signalk-web-tracker-server');
  assert.equal(options.version, pkg.version);
  assert.equal(options.dataDir, tmp);
  assert.equal(options.enabled, true);
  assert.deepEqual(options.core, { runtime: 'node' });
});

test('sends settings and ranged counts, nothing identifying', () => {
  db.ingestBatch([1, 2, 3].map(i => ({ ts: 1_800_000_000 + i * 600, lat: 37 + i * 0.01, lon: -122, env: [] })));
  telemetry.start();
  assert.deepEqual(calls.at(-1).custom(), {
    guestPassword: false,
    editorEnabled: true,
    depthUnit: 'ft',
    trackPoints: '1-999',
    logs: '0'
  });
});

test('no test endpoint or start delay is left in the options', () => {
  telemetry.start();
  const options = calls.at(-1);
  assert.equal('endpoint' in options, false, 'remove the test endpoint before committing');
  assert.equal('initialDelayMs' in options, false, 'remove the test delay before committing');
});

test('TELEMETRY=false and the Docker runtime reach the client', () => {
  process.env.TELEMETRY = 'false';
  process.env.TRACKER_RUNTIME = 'docker';
  // Re-read the environment: config.js and telemetry.js are loaded afresh.
  for (const m of ['../src/config', '../src/telemetry']) delete require.cache[require.resolve(m)];
  require('../src/telemetry').start();
  const options = calls.at(-1);
  assert.equal(options.enabled, false);
  assert.deepEqual(options.core, { runtime: 'docker' });
});
