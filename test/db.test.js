'use strict';

// db.init() removes the install ID left by older versions' usage telemetry.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'swt-db-'));
process.env.SHARED_KEY = 'test-shared-key';
process.env.DB_PATH = path.join(tmp, 'test.db');

const db = require('../src/db');
const idFile = path.join(tmp, 'thoth-install-id');

test.after(() => {
  db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('init removes a leftover install ID, and a missing one is fine', () => {
  fs.writeFileSync(idFile, 'old-id');
  db.init();
  assert.equal(fs.existsSync(idFile), false);
  db.close();

  assert.doesNotThrow(() => db.init());
});
