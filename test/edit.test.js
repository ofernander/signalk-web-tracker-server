'use strict';

// Direct edits and the boat's log ingest, which now share storeLog(). Each test
// file runs in its own process, so this one gets a throwaway db and photo dir.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'swt-edit-'));
process.env.SHARED_KEY = 'test-shared-key';
process.env.DB_PATH = path.join(tmp, 'test.db');
process.env.PHOTO_DIR = path.join(tmp, 'photos');
process.env.MOVEMENT_THRESHOLD_M = '100';
process.env.GUEST_PASSWORD_ENABLED = 'true';
process.env.GUEST_PASSWORD = 'guest-pass';
process.env.EDITOR_PASSWORD = 'editor-password-long';

const config = require('../src/config');
const db = require('../src/db');
const session = require('../src/session');
const edit = require('../src/edit');
const makeLogHandler = require('../src/ingestLog');

db.init();
test.after(() => {
  db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const photoPath = name => path.join(config.photoDir, name);
const jpeg = text => ({ mime: 'image/jpeg', data: Buffer.from(text).toString('base64') });

function fakeRes() {
  const res = { statusCode: 200, body: undefined };
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (b) => { res.body = b; return res; };
  res.end = () => res;
  res.set = () => res;
  return res;
}

function call(handler, body) {
  const res = fakeRes();
  handler({ body, ip: '127.0.0.1', get: () => undefined }, res);
  return res;
}

// The boat's own route: HMAC over the raw body, as noon-log signs it.
const boatLogHandler = makeLogHandler(() => false);
function boatPublish(payload) {
  const raw = JSON.stringify(payload);
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = crypto.createHmac('sha256', config.sharedKey).update(`${ts}.${raw}`).digest('hex');
  const headers = { 'X-Timestamp': ts, 'X-Signature': sig };
  const res = fakeRes();
  boatLogHandler({ rawBody: raw, ip: '10.0.0.9', get: (h) => headers[h] }, res);
  return res;
}

const BOAT_UUID = '11111111-2222-4333-8444-555555555555';
const boatLog = {
  uuid: BOAT_UUID,
  ts: 1_800_000_000,
  lat: 37.8,
  lon: -122.4,
  voyageName: 'Passage',
  logText: 'From the boat',
  env: [{ label: 'Wind Speed', value: 12, unit: 'kt' }],
  distanceSinceLast: 9.4,
  totalDistance: 120.5
};

test('boat ingest still stores a log and its photos, and drops stale ones on re-publish', () => {
  let res = boatPublish({ log: boatLog, photos: [jpeg('a'), jpeg('b')] });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.stored, true);
  assert.deepEqual(db.getLog(BOAT_UUID).photos, [`${BOAT_UUID}-0.jpg`, `${BOAT_UUID}-1.jpg`]);
  assert.ok(fs.existsSync(photoPath(`${BOAT_UUID}-1.jpg`)));

  res = boatPublish({ log: boatLog, photos: [jpeg('a')] });
  assert.equal(res.body.stored, false);
  assert.deepEqual(db.getLog(BOAT_UUID).photos, [`${BOAT_UUID}-0.jpg`]);
  assert.equal(fs.existsSync(photoPath(`${BOAT_UUID}-1.jpg`)), false);

  // Back to two photos for the edit tests below.
  boatPublish({ log: boatLog, photos: [jpeg('a'), jpeg('b')] });
});

test('editing a boat log keeps, drops and adds photos, and keeps its distances', () => {
  const res = call(edit.saveLog, {
    log: { uuid: BOAT_UUID, ts: boatLog.ts, lat: 37.81, lon: -122.41, voyageName: 'Passage', logText: 'Edited here', env: [] },
    photos: [{ keep: `${BOAT_UUID}-1.jpg` }, jpeg('new')]
  });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.stored, false);

  const log = db.getLog(BOAT_UUID);
  assert.equal(log.text, 'Edited here');
  assert.equal(log.lat, 37.81);
  assert.deepEqual(log.env, []);
  assert.deepEqual(log.distance, { sinceLast: 9.4, total: 120.5 });
  assert.equal(log.photos.length, 2);
  assert.equal(log.photos[0], `${BOAT_UUID}-1.jpg`);
  assert.match(log.photos[1], new RegExp(`^${BOAT_UUID}-e[0-9a-f]{8}\\.jpg$`));
  assert.equal(fs.existsSync(photoPath(`${BOAT_UUID}-0.jpg`)), false);
  assert.ok(fs.existsSync(photoPath(log.photos[1])));
});

test('a hand-written log gets a new uuid and stores its readings', () => {
  const res = call(edit.saveLog, {
    log: { ts: 1_800_000_500, lat: 37.7, lon: -122.5, voyageName: 'Hike', logText: 'Up the hill', env: [{ label: 'Baro', value: 1013, unit: 'hPa' }] }
  });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.stored, true);

  const log = db.getLog(res.body.uuid);
  assert.equal(log.text, 'Up the hill');
  assert.deepEqual(log.env, [{ label: 'Baro', value: 1013, unit: 'hPa' }]);
  assert.deepEqual(log.distance, { sinceLast: null, total: null });
});

test('a log can only keep its own photos', () => {
  const other = call(edit.saveLog, { log: { ts: 1_800_000_600, logText: 'Other' }, photos: [jpeg('x')] });
  const otherPhoto = db.getLog(other.body.uuid).photos[0];

  for (const keep of [otherPhoto, '../../.env', `${BOAT_UUID}-9.jpg`]) {
    const res = call(edit.saveLog, {
      log: { uuid: BOAT_UUID, ts: boatLog.ts, logText: 'x' },
      photos: [{ keep }]
    });
    assert.equal(res.statusCode, 400, keep);
  }
  // The other log is untouched.
  assert.ok(fs.existsSync(photoPath(otherPhoto)));
  assert.deepEqual(db.getLog(other.body.uuid).photos, [otherPhoto]);
});

test('an empty log, an unknown uuid and bad input are refused', () => {
  assert.equal(call(edit.saveLog, { log: { ts: 1_800_000_700, logText: '  ' } }).statusCode, 400);
  assert.equal(call(edit.saveLog, { log: { uuid: '99999999-2222-4333-8444-555555555555', ts: 1, logText: 'x' } }).statusCode, 404);
  assert.equal(call(edit.saveLog, { log: { ts: 'not a time', logText: 'x' } }).statusCode, 400);
  assert.equal(call(edit.saveLog, {}).statusCode, 400);
});

test('deleting a log removes its row and photo files', () => {
  const created = call(edit.saveLog, { log: { ts: 1_800_000_800, logText: 'Gone soon' }, photos: [jpeg('y')] });
  const file = db.getLog(created.body.uuid).photos[0];

  const res = call(edit.deleteLog, { uuid: created.body.uuid });
  assert.equal(res.statusCode, 200);
  assert.equal(db.getLog(created.body.uuid), null);
  assert.equal(fs.existsSync(photoPath(file)), false);

  assert.equal(call(edit.deleteLog, { uuid: created.body.uuid }).statusCode, 404);
});

test('points: delete a span, then fill a gap without snapping', () => {
  // Five fixes 100 s apart, 1 km apart heading north.
  const base = 1_800_001_000;
  const fixes = [0, 1, 2, 3, 4].map(i => ({ id: i + 1, ts: base + i * 100, lat: 37 + i * 0.009, lon: -122, env: [] }));
  db.ingestBatch(fixes);

  // Delete the middle three: the track keeps its two ends.
  assert.equal(call(edit.deletePoints, { from: base + 100, to: base + 300 }).body.deleted, 3);
  assert.deepEqual(db.getTrack().filter(p => p.ts >= base).map(p => p.ts), [base, base + 400]);

  // Fill the 400 s gap with two hand-placed points. The second sits 50 m from
  // the newest stored fix — the boat path would snap it onto that fix; this
  // path must not.
  const res = call(edit.addPoints, {
    after: base,
    points: [{ lat: 37.01, lon: -122.001 }, { lat: 37.0355, lon: -122 }]
  });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.stored, 2);

  const span = db.getTrack().filter(p => p.ts >= base);
  assert.deepEqual(span.map(p => p.ts), [base, base + 133, base + 266, base + 400]);
  assert.equal(span[2].lat, 37.0355);
  assert.deepEqual(span[1].env, []);
});

test('points: bad spans and impossible gaps are refused', () => {
  assert.equal(call(edit.deletePoints, { from: 5, to: 1 }).statusCode, 400);
  assert.equal(call(edit.deletePoints, { from: '1', to: 2 }).statusCode, 400);
  assert.equal(call(edit.addPoints, { after: 42, points: [{ lat: 1, lon: 1 }] }).statusCode, 404);

  const base = 1_800_002_000;
  db.ingestBatch([{ id: 1, ts: base, lat: 10, lon: 10 }, { id: 2, ts: base + 2, lat: 11, lon: 11 }]);
  // Two seconds between fixes holds one new point, not two.
  assert.equal(call(edit.addPoints, { after: base, points: [{ lat: 10.5, lon: 10.5 }, { lat: 10.6, lon: 10.6 }] }).statusCode, 400);
  assert.equal(call(edit.addPoints, { after: base, points: [{ lat: 95, lon: 10 }] }).statusCode, 400);
});

test('only the editor gets through to edits', () => {
  const now = Math.floor(Date.now() / 1000);
  const run = (cookie) => {
    const res = fakeRes();
    let passed = false;
    const headers = cookie ? { Cookie: `${session.COOKIE}=${cookie}` } : {};
    session.requireEditor({ get: h => headers[h] }, res, () => { passed = true; });
    return passed ? 'passed' : res.statusCode;
  };
  assert.equal(run(null), 401);
  assert.equal(run(session.sign('guest', now + 60)), 403);
  assert.equal(run(session.sign('editor', now + 60)), 'passed');
});
