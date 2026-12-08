import { installedConfig, write } from '../storage.js';
import { count, digestText, id, requireThat, utc } from '../wire/values.js';
import { advanceRelayClock } from './clock.js';

export function relayPending(db, station, now, { after = 0, limit = 50 } = {}) {
  utc(now, 'now');
  count(after, 'after', 0);
  count(limit, 'limit', 1, 256);
  id(station, 'station');
  const { relay } = installedConfig(db);
  write(db, () => advanceRelayClock(db, now));
  const known = db.prepare('SELECT 1 FROM held_items WHERE station = ? LIMIT 1').get(station);
  requireThat(known, 'unknown_station', `The relay holds no item entrusted for station ${station}`);
  const rows = db.prepare(`
    SELECT h.ordinal, h.cursor, h.envelope
    FROM held_items h
    JOIN consignments r ON r.handoff_digest = h.handoff_digest
    WHERE h.station = ? AND h.ordinal > ? AND ? < r.expires_at
    ORDER BY h.ordinal LIMIT ?
  `).all(station, after, now, limit + 1);
  const page = rows.slice(0, limit);
  return {
    relay: relay.id,
    station,
    items: page.map(row => ({ cursor: row.cursor, envelope: JSON.parse(row.envelope) })),
    next: rows.length > limit ? page.at(-1).ordinal : null
  };
}

function heldSummary(row) {
  const envelope = JSON.parse(row.envelope);
  return {
    station: row.station,
    topic: row.topic,
    sequence: row.sequence,
    digest: row.envelope_digest,
    cursor: row.cursor,
    issuer: envelope.body.issuer,
    segment: envelope.body.segment,
    action: envelope.body.action,
    heading: envelope.body.notice ? envelope.body.notice.heading : null,
    receivedAt: row.received_at,
    custodyAt: row.custody_at
  };
}

export function relayHeld(db, { station = null, after = 0, limit = 50 } = {}) {
  count(after, 'after', 0);
  count(limit, 'limit', 1, 256);
  if (station !== null) {
    id(station, 'station');
  }
  const { relay } = installedConfig(db);
  const rows = db.prepare(`
    SELECT h.*, c.custody_at
    FROM held_items h JOIN consignments c ON c.handoff_digest = h.handoff_digest
    WHERE (? IS NULL OR h.station = ?) AND h.ordinal > ?
    ORDER BY h.ordinal LIMIT ?
  `).all(station, station, after, limit + 1);
  const page = rows.slice(0, limit);
  return {
    relay: relay.id,
    items: page.map(heldSummary),
    next: rows.length > limit ? page.at(-1).ordinal : null
  };
}

export function relayObservation(db, digest) {
  digestText(digest, 'digest');
  const { relay } = installedConfig(db);
  const row = db.prepare(`
    SELECT h.envelope, h.handoff_digest, c.document, c.custody_at
    FROM held_items h JOIN consignments c ON c.handoff_digest = h.handoff_digest
    WHERE h.envelope_digest = ?
  `).get(digest);
  requireThat(row, 'unknown_observation', 'The relay holds no item with this envelope digest');
  return {
    relay: relay.id,
    envelope: JSON.parse(row.envelope),
    handoff: JSON.parse(row.document),
    custodyAt: row.custody_at
  };
}
