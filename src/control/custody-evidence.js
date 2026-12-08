import { installedConfig } from '../storage.js';
import { readCustody } from '../wire/messages.js';
import { fingerprint, verifySigned } from '../wire/signing.js';
import { count, id, record, requireThat, utc } from '../wire/values.js';
import { parseDirectory, findRelay } from './directory.js';

export function exportCustodyEvidence(db, topic, sequence, station) {
  id(topic, 'topic');
  count(sequence, 'sequence', 1);
  id(station, 'station');
  installedConfig(db);
  const rows = db.prepare(`
    SELECT c.relay, c.custody_at, c.received_at, c.document
    FROM custody c
    JOIN deliveries d ON d.ordinal = c.delivery
    WHERE d.topic = ? AND d.sequence = ? AND d.station = ?
    ORDER BY c.ordinal
  `).all(topic, sequence, station);
  requireThat(rows.length, 'unknown_custody', 'No custody proof is recorded for that delivery');
  return {
    topic,
    sequence,
    station,
    proofs: rows.map(row => ({
      relay: row.relay,
      custodyAt: row.custody_at,
      receivedAt: row.received_at,
      custody: JSON.parse(row.document)
    }))
  };
}

export function verifyCustodyEvidence(directoryInput, input) {
  const directory = parseDirectory(directoryInput);
  record(input, ['topic', 'sequence', 'station', 'proofs'], 'custody evidence');
  id(input.topic, 'topic');
  count(input.sequence, 'sequence', 1);
  id(input.station, 'station');
  requireThat(Array.isArray(input.proofs) && input.proofs.length > 0 && input.proofs.length <= 64,
    'invalid_input', 'Custody evidence must carry between 1 and 64 proofs');
  const seen = new Set();
  const proofs = input.proofs.map(entry => {
    record(entry, ['relay', 'custodyAt', 'receivedAt', 'custody'], 'custody proof');
    id(entry.relay, 'relay');
    utc(entry.custodyAt, 'custodyAt');
    utc(entry.receivedAt, 'receivedAt');
    requireThat(entry.receivedAt >= entry.custodyAt,
      'evidence_conflict', 'Custody ingestion time is earlier than the signed custody time');
    const relay = findRelay(directory, entry.relay);
    const custody = readCustody(entry.custody);
    verifySigned('custody', custody, relay.publicKey);
    const body = custody.body;
    requireThat(body.relay === entry.relay && body.station === input.station
      && body.topic === input.topic && body.sequence === input.sequence
      && body.custodyAt === entry.custodyAt,
    'evidence_conflict', 'Custody proof does not match the claimed delivery or relay');
    const digest = fingerprint(custody);
    requireThat(!seen.has(digest), 'evidence_conflict', 'Custody evidence repeats a proof');
    seen.add(digest);
    return { relay: entry.relay, custodyAt: entry.custodyAt, digest };
  });
  return { topic: input.topic, sequence: input.sequence, station: input.station, proofs };
}
