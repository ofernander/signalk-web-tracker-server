/**
 * Direct edits — the editor's way into the same storage the boat's ingest uses.
 *
 *   POST /api/edit/log            create or update a log (+ photos)
 *   POST /api/edit/log/delete     delete a log and its photo files
 *   POST /api/edit/points/delete  delete points in a time span
 *   POST /api/edit/points/add     fill a gap after a point with hand-placed points
 *
 * Routed behind session.requireEditor + requireFetch (server.js). Validation and
 * storage are the boat path's own (normalizeLog, decodePhotos, storeLog,
 * normalizePoint, ingestBatch), so a direct edit is held to the same rules.
 *
 * There is one copy of the data: whichever saves last wins. A boat re-publish of
 * a log replaces a direct edit to it; hand-written logs get a server uuid the
 * boat never sees, so it never touches them.
 */
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const db = require('./db');
const config = require('./config');
const { storeLog, normalizeLog, decodePhotos, MAX_PHOTOS } = require('./ingestLog');
const { normalizePoint } = require('./ingest');

// One gap-fill at a time is a hand-drawn route, not a bulk import.
const MAX_ADDED_POINTS = 500;

function bad(res, error) {
  return res.status(400).json({ error });
}

/**
 * POST api/edit/log
 * { log: { uuid?, ts, lat, lon, voyageName, logText, env }, photos: [ {keep} | {mime, data} ] }
 *
 * No uuid creates a log. A uuid must name an existing log. Photos are listed in
 * display order: {keep: filename} retains one of this log's current photos,
 * {mime, data} adds a new one. Anything left out is removed.
 */
function saveLog(req, res) {
  const body = req.body || {};
  const raw = body.log && typeof body.log === 'object' ? body.log : null;
  if (!raw) return bad(res, 'expected { log: {...} }');

  let existing = null;
  if (raw.uuid !== undefined) {
    existing = typeof raw.uuid === 'string' ? db.getLog(raw.uuid.toLowerCase()) : null;
    if (!existing) return res.status(404).json({ error: 'log not found' });
  }
  const uuid = existing ? existing.uuid : crypto.randomUUID();

  // Distances come from noon-log and the editor form has no way to supply
  // them: carry an existing log's over untouched, leave a new one's empty.
  const log = normalizeLog({
    ...raw,
    uuid,
    distanceSinceLast: existing ? existing.distance.sinceLast : null,
    totalDistance: existing ? existing.distance.total : null
  });
  if (!log) return bad(res, 'invalid log');

  const entries = body.photos === undefined ? [] : body.photos;
  if (!Array.isArray(entries)) return bad(res, 'photos must be an array');
  if (entries.length > MAX_PHOTOS) return bad(res, 'too many photos');

  const isKeep = p => p && typeof p === 'object' && p.keep !== undefined;
  const decoded = decodePhotos(entries.filter(p => !isKeep(p)));
  if (decoded.error) return bad(res, decoded.error);

  // A kept filename must already belong to THIS log — never another log's
  // photo, and never a path from the wire.
  const owned = new Set(existing ? existing.photos : []);
  const used = new Set();
  const photos = [];
  let next = 0;
  for (const p of entries) {
    if (isKeep(p)) {
      if (!owned.has(p.keep) || used.has(p.keep)) return bad(res, 'unknown photo');
      used.add(p.keep);
      photos.push({ name: p.keep });
    } else {
      const d = decoded.photos[next++];
      // Random suffix, not the boat's -<index>: a kept photo may already hold
      // any index name, and the same name must always mean the same image
      // (photos are served with a long immutable cache).
      const name = `${uuid}-e${crypto.randomBytes(4).toString('hex')}.${d.ext}`;
      photos.push({ name, buf: d.buf });
    }
  }

  const hasText = typeof log.logText === 'string' && log.logText.trim().length > 0;
  if (!hasText && photos.length === 0) return bad(res, 'a log needs text or a photo');

  let stored;
  try {
    ({ stored } = storeLog(log, photos));
  } catch (error) {
    console.error(`[edit] log storage error: ${error.message}`);
    return res.status(500).json({ error: 'storage error' });
  }

  console.log(`[edit] log ${uuid} ${stored ? 'created' : 'updated'}, ${photos.length} photo(s)`);
  return res.json({ uuid, stored });
}

/** POST api/edit/log/delete { uuid } */
function deleteLog(req, res) {
  const uuid = req.body && typeof req.body.uuid === 'string' ? req.body.uuid.toLowerCase() : null;
  if (!uuid) return bad(res, 'expected { uuid }');

  let result;
  try {
    result = db.deleteLog(uuid);
  } catch (error) {
    console.error(`[edit] log delete error: ${error.message}`);
    return res.status(500).json({ error: 'storage error' });
  }
  if (!result.deleted) return res.status(404).json({ error: 'log not found' });

  // Filenames come from the db, which only ever holds server-generated names.
  for (const name of result.filenames) {
    try { fs.unlinkSync(path.join(config.photoDir, name)); } catch { /* best effort */ }
  }
  console.log(`[edit] log ${uuid} deleted`);
  return res.json({ deleted: true });
}

/**
 * POST api/edit/points/delete { from, to } — epoch seconds, inclusive. from = to
 * deletes one point. The track line simply joins whatever remains.
 */
function deletePoints(req, res) {
  const { from, to } = req.body || {};
  if (!Number.isInteger(from) || !Number.isInteger(to) || from > to) {
    return bad(res, 'expected integer { from, to } with from <= to');
  }

  let deleted;
  try {
    deleted = db.deletePoints(from, to);
  } catch (error) {
    console.error(`[edit] point delete error: ${error.message}`);
    return res.status(500).json({ error: 'storage error' });
  }
  console.log(`[edit] ${deleted} point(s) deleted between ${from} and ${to}`);
  return res.json({ deleted });
}

/**
 * POST api/edit/points/add { after, points: [{ lat, lon }] }
 *
 * Fills the gap after the point at `after` (epoch seconds). The new points get
 * times spread evenly between that point and the next one — or now, after the
 * last point — so they slot into the track in the order they were drawn. No
 * readings: there is no data for those moments.
 */
function addPoints(req, res) {
  const { after, points } = req.body || {};
  if (!Number.isInteger(after)) return bad(res, 'expected integer { after }');
  if (!Array.isArray(points) || points.length === 0) return bad(res, 'expected { points: [...] }');
  if (points.length > MAX_ADDED_POINTS) return bad(res, 'too many points');

  if (!db.hasPointAt(after)) return res.status(404).json({ error: 'point not found' });
  const until = db.getNextPointTs(after) ?? Math.floor(Date.now() / 1000);

  // Each new point needs its own whole second strictly between the two ends.
  const gap = until - after;
  if (gap < points.length + 1) return bad(res, 'not enough time between points for that many');

  const clean = [];
  for (let i = 0; i < points.length; i++) {
    const p = points[i] || {};
    const ts = after + Math.floor(((i + 1) * gap) / (points.length + 1));
    const np = normalizePoint({ ts, lat: p.lat, lon: p.lon, env: [] });
    if (!np) return bad(res, 'invalid point');
    clean.push(np);
  }

  let stored;
  try {
    ({ stored } = db.ingestBatch(clean, { snap: false }));
  } catch (error) {
    console.error(`[edit] point add error: ${error.message}`);
    return res.status(500).json({ error: 'storage error' });
  }
  console.log(`[edit] ${stored} point(s) added after ${after}`);
  return res.json({ stored });
}

module.exports = { saveLog, deleteLog, deletePoints, addPoints };
