import { installedConfig, write } from '../storage.js';
import { readConsignment, consignmentItem } from '../wire/bundle.js';
import { assertReceivingWindow, WIRE_VERSION } from '../wire/messages.js';
import { fingerprint, signBody, signer, verifySigned } from '../wire/signing.js';
import { DispatchError, requireThat, utc } from '../wire/values.js';
import { advanceRelayClock } from './clock.js';

function verifyHandoff(config, handoff, envelope, digest) {
  const { body } = handoff;
  requireThat(body.relay === config.relay.id, 'wrong_recipient', 'Handoff is entrusted to another relay');
  const issuer = config.issuers.find(item => item.id === body.issuer);
  requireThat(issuer, 'untrusted_issuer', 'The relay has no pinned key for the issuer');
  verifySigned('handoff', handoff, issuer.publicKey);
  requireThat(envelope.body.issuer === body.issuer, 'untrusted_issuer',
    'Envelope issuer does not match the signed handoff');
  verifySigned('notice', envelope, issuer.publicKey);
  requireThat(body.envelopeDigest === digest, 'evidence_conflict',
    'Handoff digest does not match the accompanying envelope');
  requireThat(envelope.body.station === body.station && envelope.body.segment === body.segment
    && envelope.body.topic === body.topic && envelope.body.sequence === body.sequence
    && envelope.body.issuedAt === body.issuedAt && envelope.body.expiresAt === body.expiresAt,
  'evidence_conflict', 'Handoff fields do not match the signed envelope');
}

export function acceptConsignment(db, input, privateKey, now) {
  utc(now, 'now');
  const consignment = readConsignment(input);
  const config = installedConfig(db);
  requireThat(consignment.relay === config.relay.id, 'wrong_recipient', 'Consignment is addressed to another relay');
  requireThat(consignment.station && consignment.items.every(item => item.handoff.body.station === consignment.station),
    'wrong_recipient', 'Consignment mixes stations');
  const key = signer(privateKey, config.relay.publicKey);
  const accepted = [];
  const rejected = [];
  advanceRelayClock(db, now);
  for (const item of consignment.items) {
    try {
      const { handoff, envelope } = consignmentItem(item);
      const digest = fingerprint(envelope);
      verifyHandoff(config, handoff, envelope, digest);
      assertReceivingWindow(envelope.body, now);
      const handoffDigest = fingerprint(handoff);
      const result = write(db, () => {
        const knownHandoff = db.prepare('SELECT handoff_digest, custody_at, expires_at FROM consignments WHERE handoff_digest = ?')
          .get(handoffDigest);
        if (knownHandoff) {
          requireThat(now < knownHandoff.expires_at, 'outside_validity',
            'The replayed handoff is outside its receiving window');
          const custody = signBody('custody', {
            version: WIRE_VERSION,
            relay: config.relay.id,
            station: envelope.body.station,
            topic: envelope.body.topic,
            sequence: envelope.body.sequence,
            envelopeDigest: digest,
            custodyAt: knownHandoff.custody_at
          }, key);
          return { cursor: item.cursor, digest, custody, replayed: true };
        }
        const held = db.prepare('SELECT ordinal FROM held_items WHERE envelope_digest = ?').get(digest);
        requireThat(!held, 'already_held', 'The relay already holds this envelope under another handoff');
        db.prepare(`
          INSERT INTO consignments(handoff_digest, issuer, station, segment, topic, sequence,
            cursor, issued_at, expires_at, custody_at, document)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(handoffDigest, handoff.body.issuer, handoff.body.station, handoff.body.segment,
          handoff.body.topic, handoff.body.sequence, item.cursor,
          handoff.body.issuedAt, handoff.body.expiresAt, now, JSON.stringify(handoff));
        db.prepare(`
          INSERT INTO held_items(station, envelope_digest, topic, sequence, cursor, envelope, handoff_digest, received_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(envelope.body.station, digest, envelope.body.topic, envelope.body.sequence,
          item.cursor, JSON.stringify(envelope), handoffDigest, now);
        const custody = signBody('custody', {
          version: WIRE_VERSION,
          relay: config.relay.id,
          station: envelope.body.station,
          topic: envelope.body.topic,
          sequence: envelope.body.sequence,
          envelopeDigest: digest,
          custodyAt: now
        }, key);
        return { cursor: item.cursor, digest, custody, replayed: false };
      });
      accepted.push(result);
    } catch (error) {
      if (!(error instanceof DispatchError)) {
        throw error;
      }
      rejected.push({ cursor: item.cursor, code: error.code, message: error.message });
    }
  }
  return { relay: config.relay.id, station: consignment.station, accepted, rejected };
}
