import { installedConfig } from '../storage.js';
import { WIRE_VERSION } from '../wire/messages.js';
import { fingerprint, signBody, signer } from '../wire/signing.js';
import { count, requireThat, utc } from '../wire/values.js';
import { findRelay, findStation } from './directory.js';

function pendingRows(db, station, now, after, limit) {
  return db.prepare(`
    SELECT d.ordinal, d.envelope, d.envelope_digest, r.issued_at, r.expires_at
    FROM deliveries d
    JOIN releases r ON d.topic = r.topic AND d.sequence = r.sequence
    LEFT JOIN receipts a ON a.delivery = d.ordinal
    WHERE d.station = ? AND d.ordinal > ? AND a.delivery IS NULL
      AND r.issued_at <= ? AND ? < r.expires_at
    ORDER BY d.ordinal LIMIT ?
  `).all(station, after, now, now, limit + 1);
}

export function buildConsignment(db, { relay, station, now, after = 0, limit = 50, key }) {
  utc(now, 'now');
  count(after, 'after', 0);
  count(limit, 'limit', 1, 256);
  const directory = installedConfig(db);
  const relayEntry = findRelay(directory, relay);
  const stationEntry = findStation(directory, station);
  const rows = pendingRows(db, station, now, after, limit);
  requireThat(rows.length > 0, 'no_pending_delivery',
    `No unconfirmed envelope is currently queued for station ${station}`);
  const page = rows.slice(0, limit);
  const issuerKeys = new Map(directory.issuers.map(issuer => [issuer.id, issuer.publicKey]));
  const items = page.map(row => {
    const envelope = JSON.parse(row.envelope);
    const { body } = envelope;
    const issuerKey = issuerKeys.get(body.issuer);
    requireThat(issuerKey, 'unknown_issuer', `No registered issuer ${body.issuer}`);
    const signingKey = signer(key, issuerKey);
    requireThat(fingerprint(envelope) === row.envelope_digest,
      'evidence_conflict', 'Stored envelope digest does not match its document');
    const handoff = signBody('handoff', {
      version: WIRE_VERSION,
      issuer: body.issuer,
      relay: relayEntry.id,
      station: stationEntry.id,
      segment: stationEntry.segment,
      topic: body.topic,
      sequence: body.sequence,
      envelopeDigest: row.envelope_digest,
      issuedAt: row.issued_at,
      expiresAt: row.expires_at
    }, signingKey);
    return { cursor: row.ordinal, handoff, envelope };
  });
  return {
    relay: relayEntry.id,
    station: stationEntry.id,
    items,
    next: rows.length > limit ? page.at(-1).ordinal : null
  };
}
