import { installedConfig, write } from '../storage.js';
import { readCustody } from '../wire/messages.js';
import { fingerprint, verifySigned } from '../wire/signing.js';
import { DispatchError, id, record, requireThat, utc } from '../wire/values.js';
import { findRelay, findStation } from './directory.js';

function matchingDelivery(db, body) {
  const row = db.prepare(`
    SELECT d.ordinal, d.envelope_digest, r.issued_at, r.expires_at
    FROM deliveries d JOIN releases r ON r.topic = d.topic AND r.sequence = d.sequence
    WHERE d.station = ? AND d.topic = ? AND d.sequence = ?
  `).get(body.station, body.topic, body.sequence);
  requireThat(row && row.envelope_digest === body.envelopeDigest,
    'unknown_delivery', 'Custody proof does not identify an issued envelope for this station');
  return row;
}

export function acceptCustody(db, document, now) {
  utc(now, 'now');
  const custody = readCustody(document);
  const { body } = custody;
  const directory = installedConfig(db);
  findStation(directory, body.station);
  const relay = findRelay(directory, body.relay);
  verifySigned('custody', custody, relay.publicKey);
  const digest = fingerprint(custody);
  return write(db, () => {
    const delivery = matchingDelivery(db, body);
    const old = db.prepare('SELECT digest, received_at FROM custody WHERE digest = ?').get(digest);
    if (old) {
      return { relay: body.relay, station: body.station, digest: body.envelopeDigest,
        custodyAt: body.custodyAt, receivedAt: old.received_at, replayed: true };
    }
    requireThat(body.custodyAt <= now, 'future_receipt', 'Custody time cannot be later than proof ingestion');
    requireThat(body.custodyAt >= delivery.issued_at && body.custodyAt < delivery.expires_at,
      'outside_validity', 'Custody must be observed while the envelope remains deliverable');
    const prior = db.prepare('SELECT digest FROM custody WHERE delivery = ? AND relay = ?')
      .get(delivery.ordinal, body.relay);
    requireThat(!prior, 'custody_conflict', 'A different custody proof was already recorded for this relay and envelope');
    db.prepare('INSERT INTO custody(delivery, relay, digest, custody_at, received_at, document) VALUES (?, ?, ?, ?, ?, ?)')
      .run(delivery.ordinal, body.relay, digest, body.custodyAt, now, JSON.stringify(custody));
    return { relay: body.relay, station: body.station, digest: body.envelopeDigest,
      custodyAt: body.custodyAt, receivedAt: now, replayed: false };
  });
}

export function acceptCustodyBatch(db, input, now) {
  record(input, ['relay', 'items'], 'custody batch');
  id(input.relay, 'relay');
  findRelay(installedConfig(db), input.relay);
  requireThat(Array.isArray(input.items) && input.items.length <= 256,
    'invalid_input', 'Custody batch must contain at most 256 items');
  const accepted = [];
  const rejected = [];
  for (const [index, document] of input.items.entries()) {
    try {
      const custody = readCustody(document);
      requireThat(custody.body.relay === input.relay, 'wrong_recipient', 'Custody proof belongs to another relay');
      accepted.push({ index, ...acceptCustody(db, custody, now) });
    } catch (error) {
      if (!(error instanceof DispatchError)) {
        throw error;
      }
      rejected.push({ index, code: error.code, message: error.message });
    }
  }
  return { relay: input.relay, accepted, rejected };
}
