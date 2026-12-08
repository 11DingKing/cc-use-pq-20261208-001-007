import { installedConfig } from '../storage.js';
import { utc } from '../wire/values.js';
import { findStation } from './directory.js';

export function relayRoutes(db, station, now) {
  utc(now, 'now');
  const entry = findStation(installedConfig(db), station);
  const rows = db.prepare(`
    SELECT d.ordinal, d.topic, d.sequence, d.envelope_digest, r.action, r.expires_at,
      a.outcome, a.received_at AS receipt_at,
      c.relay, c.custody_at, c.received_at AS custody_received_at
    FROM deliveries d
    JOIN releases r ON r.topic = d.topic AND r.sequence = d.sequence
    LEFT JOIN receipts a ON a.delivery = d.ordinal
    LEFT JOIN custody c ON c.delivery = d.ordinal
    WHERE d.station = ? AND r.issued_at <= ?
    ORDER BY d.ordinal, c.ordinal
  `).all(station, now);
  const deliveries = new Map();
  for (const row of rows) {
    const key = `${row.topic}:${row.sequence}`;
    if (!deliveries.has(key)) {
      deliveries.set(key, {
        topic: row.topic,
        sequence: row.sequence,
        digest: row.envelope_digest,
        action: row.action,
        expiresAt: row.expires_at,
        confirmed: row.receipt_at && row.receipt_at <= now
          ? { outcome: row.outcome, receivedAt: row.receipt_at }
          : null,
        custody: []
      });
    }
    const delivery = deliveries.get(key);
    if (row.relay) {
      delivery.custody.push({
        relay: row.relay,
        custodyAt: row.custody_at,
        receivedAt: row.custody_received_at
      });
    }
  }
  return { station, segment: entry.segment, at: now, topics: [...deliveries.values()] };
}

export function relayDirectory(db) {
  const directory = installedConfig(db);
  return { relays: (directory.relays ?? []).map(({ id }) => ({ id })) };
}
