import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import { auditControl } from '../src/control/audit.js';
import { acceptCustody, acceptCustodyBatch } from '../src/control/custody.js';
import { exportCustodyEvidence, verifyCustodyEvidence } from '../src/control/custody-evidence.js';
import { parseDirectory, relayProvisioning } from '../src/control/directory.js';
import { releaseStatus, pendingDeliveries } from '../src/control/delivery.js';
import { buildConsignment } from '../src/control/handoff.js';
import { relayRoutes } from '../src/control/routes.js';
import { acceptReceipt } from '../src/control/receipts.js';
import { receivePage } from '../src/panel/page.js';
import { openControl } from '../src/control/database.js';
import { openRelay } from '../src/relay/database.js';
import { acceptConsignment } from '../src/relay/inbound.js';
import { relayHeld, relayObservation, relayPending } from '../src/relay/outbound.js';
import { fingerprint } from '../src/wire/signing.js';
import { at, code, emit, setup, signed } from './support.js';

function handoff(ctx, relayId, station, now = at(1), options = {}) {
  return buildConsignment(ctx.control, {
    relay: relayId, station, now, key: ctx.keys.desk.privateKey, ...options
  });
}

function deliveryPage(relayPage) {
  return { station: relayPage.station, items: relayPage.items, next: relayPage.next };
}

test('直达发布、领取与查证在引入中继后保持不变', t => {
  const ctx = setup(t);
  const panel = ctx.panel('alpha');
  emit(ctx, { expiresAt: at(40) });
  // The direct station queue is unaffected by relay registration
  const direct = pendingDeliveries(ctx.control, 'alpha', at(1));
  assert.equal(direct.items.length, 1);
  const receipt = receivePage(panel, direct, ctx.keys.alpha.privateKey, at(2)).receipts.items[0];
  assert.equal(receipt.body.outcome, 'applied');
  acceptReceipt(ctx.control, receipt, at(3));
  // Once the panel receipt is recorded, neither the direct queue nor a fresh handoff carries it
  assert.equal(pendingDeliveries(ctx.control, 'alpha', at(4)).items.length, 0);
  assert.throws(() => buildConsignment(ctx.control,
    { relay: 'east', station: 'alpha', now: at(4), key: ctx.keys.desk.privateKey }),
  code('no_pending_delivery'));
  // Status and evidence queries keep reporting the on-site confirmation, not relay custody
  assert.equal(releaseStatus(ctx.control, 'detour', 1, at(4)).counts.applied, 1);
  assert.equal(relayRoutes(ctx.control, 'alpha', at(4)).topics[0].confirmed.outcome, 'applied');
});

test('名册登记独立中继身份，密钥与站点、签发方互不复用', t => {
  const ctx = setup(t);
  assert.deepEqual(ctx.directory.relays.map(relay => relay.id), ['east', 'west']);
  assert.equal(relayProvisioning(ctx.directory, 'east').relay.id, 'east');
  assert.throws(() => relayProvisioning(ctx.directory, 'north'), code('unknown_relay'));
  const duplicatedKey = structuredClone(ctx.directory);
  duplicatedKey.relays[0].publicKey = duplicatedKey.issuers[0].publicKey;
  assert.throws(() => parseDirectory(duplicatedKey), code('duplicate_identity'));
  const duplicatedId = structuredClone(ctx.directory);
  duplicatedId.relays[1].id = 'east';
  assert.throws(() => parseDirectory(duplicatedId), code('invalid_input'));
  const clashWithStation = structuredClone(ctx.directory);
  clashWithStation.relays[0].id = 'alpha';
  assert.throws(() => parseDirectory(clashWithStation), code('duplicate_identity'));
});

test('中继只领取签发给自己的交接件，信封与交接指纹必须吻合', t => {
  const ctx = setup(t);
  const east = ctx.relay('east');
  const west = ctx.relay('west');
  emit(ctx, { expiresAt: at(30) });
  const consignment = handoff(ctx, 'east', 'alpha');
  assert.throws(() => acceptConsignment(west, consignment, ctx.keys.west.privateKey, at(2)),
    code('wrong_recipient'));
  const accepted = acceptConsignment(east, consignment, ctx.keys.east.privateKey, at(2));
  assert.equal(accepted.accepted.length, 1);
  assert.equal(accepted.rejected.length, 0);
  assert.equal(accepted.accepted[0].replayed, false);
  assert.equal(accepted.accepted[0].custody.body.relay, 'east');
  assert.equal(accepted.accepted[0].digest, consignment.items[0].handoff.body.envelopeDigest);

  // Replaying the identical consignment restores the same custody proof and stores nothing twice
  const replay = acceptConsignment(east, consignment, ctx.keys.east.privateKey, at(3));
  assert.equal(replay.accepted[0].replayed, true);
  assert.equal(replay.accepted[0].custody.signature, accepted.accepted[0].custody.signature);
  assert.equal(relayHeld(east).items.length, 1);
});

test('篡改信封或交接签名被隔离，坏件不会进入中继暂存', t => {
  const ctx = setup(t);
  const east = ctx.relay('east');
  emit(ctx, { expiresAt: at(30) });
  const base = handoff(ctx, 'east', 'alpha');

  const tamperedEnvelope = structuredClone(base);
  tamperedEnvelope.items[0].envelope.body.notice.heading = '伪造公告';
  const envelopeResult = acceptConsignment(east, tamperedEnvelope, ctx.keys.east.privateKey, at(2));
  assert.deepEqual(envelopeResult.rejected.map(item => item.code), ['invalid_signature']);
  assert.equal(envelopeResult.accepted.length, 0);
  assert.equal(relayHeld(east).items.length, 0);

  const tamperedHandoff = structuredClone(base);
  tamperedHandoff.items[0].handoff.body.envelopeDigest = 'a'.repeat(64);
  const handoffResult = acceptConsignment(east, tamperedHandoff, ctx.keys.east.privateKey, at(3));
  assert.deepEqual(handoffResult.rejected.map(item => item.code), ['invalid_signature']);
  assert.equal(relayHeld(east).items.length, 0);

  // A handoff signed by the desk but entrusted to a different relay is refused at the door
  const forWest = handoff(ctx, 'west', 'alpha');
  assert.throws(() => acceptConsignment(east, forWest, ctx.keys.east.privateKey, at(3)),
    code('wrong_recipient'));
});

test('未确认公告可在两个中继间切换搬运，屏重复取得只形成一次应用', t => {
  const ctx = setup(t);
  const east = ctx.relay('east');
  const west = ctx.relay('west');
  const panel = ctx.panel('alpha');
  emit(ctx, { expiresAt: at(40) });
  const envelopeDigest = fingerprint((handoff(ctx, 'east', 'alpha')).items[0].envelope);

  // First relay takes custody, then goes offline before the panel collects
  const first = handoff(ctx, 'east', 'alpha');
  const eastCustody = acceptConsignment(east, first, ctx.keys.east.privateKey, at(2)).accepted[0].custody;
  acceptCustody(ctx.control, eastCustody, at(3));

  // Desk reroutes the still-unconfirmed envelope through the reachable relay
  const rerouted = handoff(ctx, 'west', 'alpha', at(4));
  assert.equal(rerouted.items[0].handoff.body.envelopeDigest, envelopeDigest);
  const westCustody = acceptConsignment(west, rerouted, ctx.keys.west.privateKey, at(5)).accepted[0].custody;
  acceptCustody(ctx.control, westCustody, at(6));

  // Panel collects from the second relay and applies once
  const westPage = relayPending(west, 'alpha', at(7));
  const firstReceive = receivePage(panel, deliveryPage(westPage), ctx.keys.alpha.privateKey, at(8));
  assert.equal(firstReceive.receipts.items[0].body.outcome, 'applied');

  // The first relay recovers still holding the same envelope; redelivery replays the same receipt
  const eastPage = relayPending(east, 'alpha', at(9));
  const secondReceive = receivePage(panel, deliveryPage(eastPage), ctx.keys.alpha.privateKey, at(10));
  assert.equal(secondReceive.receipts.items[0].signature, firstReceive.receipts.items[0].signature);
  assert.equal(secondReceive.receipts.items[0].body.envelopeDigest, envelopeDigest);

  // Custody proofs never count as reception; only the panel receipt confirms application
  const beforeReceipt = relayRoutes(ctx.control, 'alpha', at(10)).topics[0];
  assert.equal(beforeReceipt.confirmed, null);
  assert.deepEqual(beforeReceipt.custody.map(item => item.relay).sort(), ['east', 'west']);
  acceptReceipt(ctx.control, firstReceive.receipts.items[0], at(11));
  const afterReceipt = relayRoutes(ctx.control, 'alpha', at(11)).topics[0];
  assert.equal(afterReceipt.confirmed.outcome, 'applied');
  assert.equal(releaseStatus(ctx.control, 'detour', 1, at(11)).counts.applied, 1);
  assert.equal(auditControl(ctx.control).ok, true);
});

test('保管证明由中继密钥签发，值守台按中继身份核验并区分归账', t => {
  const ctx = setup(t);
  const east = ctx.relay('east');
  emit(ctx, { expiresAt: at(40) });
  const consignment = handoff(ctx, 'east', 'alpha');
  const { custody } = acceptConsignment(east, consignment, ctx.keys.east.privateKey, at(2)).accepted[0];

  const imported = acceptCustody(ctx.control, custody, at(3));
  assert.deepEqual({ ...imported, receivedAt: null, replayed: false },
    { relay: 'east', station: 'alpha', digest: custody.body.envelopeDigest,
      custodyAt: at(2), receivedAt: null, replayed: false });
  assert.equal(acceptCustody(ctx.control, custody, at(4)).replayed, true);

  // A proof carrying east's key inside a west-labelled batch is refused at the recipient check
  const west = ctx.relay('west');
  const foreignConsignment = handoff(ctx, 'west', 'alpha', at(2));
  const foreign = acceptConsignment(west, foreignConsignment, ctx.keys.west.privateKey, at(5)).accepted[0].custody;
  const batch = acceptCustodyBatch(ctx.control, { relay: 'west', items: [foreign, custody] }, at(6));
  assert.equal(batch.accepted.length, 1);
  assert.equal(batch.accepted[0].relay, 'west');
  assert.deepEqual(batch.rejected.map(item => item.code), ['wrong_recipient']);

  // A single-item import trusts the relay identity carried inside the proof: west's proof is
  // credited to west. The security boundary is that west's key cannot mint an east proof.
  const westImport = acceptCustody(ctx.control, foreign, at(7));
  assert.equal(westImport.relay, 'west');
  const spoofedEast = structuredClone(foreign);
  spoofedEast.body.relay = 'east';
  assert.throws(() => acceptCustody(ctx.control, spoofedEast, at(8)), code('invalid_signature'));
  const routes = relayRoutes(ctx.control, 'alpha', at(8)).topics[0];
  assert.deepEqual(routes.custody.map(item => item.relay).sort(), ['east', 'west']);

  // Custody cannot be observed inside the validity window of an expired handoff
  const expired = handoff(ctx, 'east', 'beta', at(2));
  const late = acceptConsignment(east, expired, ctx.keys.east.privateKey, at(41));
  assert.deepEqual(late.rejected.map(item => item.code), ['outside_validity']);
});

test('中继材料可见公告、片区与站点，观察件可独立核对且不暴露他站件', t => {
  const ctx = setup(t);
  const east = ctx.relay('east');
  emit(ctx, { expiresAt: at(40) });
  const consignment = handoff(ctx, 'east', 'alpha');
  acceptConsignment(east, consignment, ctx.keys.east.privateKey, at(2));
  const held = relayHeld(east, { station: 'alpha' });
  assert.equal(held.items.length, 1);
  const summary = held.items[0];
  assert.deepEqual([summary.station, summary.topic, summary.heading],
    ['alpha', 'detour', '北路施工']);
  const observation = relayObservation(east, summary.digest);
  assert.equal(observation.handoff.body.relay, 'east');
  assert.equal(observation.envelope.body.segment, 'hill');
  assert.equal(fingerprint(observation.envelope), summary.digest);
  assert.throws(() => relayPending(east, 'beta', at(3)), code('unknown_station'));
  assert.throws(() => relayObservation(east, 'a'.repeat(64)), code('unknown_observation'));
});

test('防御审计识别被篡改的保管证明和未知中继', t => {
  const ctx = setup(t);
  const east = ctx.relay('east');
  emit(ctx, { expiresAt: at(40) });
  const proof = acceptConsignment(east, handoff(ctx, 'east', 'alpha'),
    ctx.keys.east.privateKey, at(2)).accepted[0].custody;
  acceptCustody(ctx.control, proof, at(3));
  assert.equal(auditControl(ctx.control).ok, true);
  assert.equal(auditControl(ctx.control).custody, 1);

  ctx.control.exec("UPDATE custody SET relay = 'west' WHERE ordinal = 1");
  const tamperedIndex = auditControl(ctx.control);
  assert.equal(tamperedIndex.ok, false);
  assert.ok(tamperedIndex.issues.some(issue => issue.code === 'invalid_signature'));
  ctx.control.exec("UPDATE custody SET relay = 'east' WHERE ordinal = 1");
  assert.equal(auditControl(ctx.control).ok, true);

  // Altering the signed document invalidates its signature first
  const originalDocument = ctx.control.prepare('SELECT document FROM custody WHERE ordinal = 1').get().document;
  const stored = JSON.parse(originalDocument);
  stored.body.custodyAt = at(1);
  ctx.control.prepare('UPDATE custody SET document = ? WHERE ordinal = 1').run(JSON.stringify(stored));
  assert.ok(auditControl(ctx.control).issues.some(issue => issue.code === 'invalid_signature'));

  // Restore the valid document, then drift the indexed column: signature stays valid but the
  // recorded custody time no longer matches the signed proof or its validity window
  ctx.control.prepare('UPDATE custody SET document = ? WHERE ordinal = 1').run(originalDocument);
  ctx.control.prepare('UPDATE custody SET custody_at = ? WHERE ordinal = 1').run(at(1));
  const windowMismatch = auditControl(ctx.control);
  assert.ok(windowMismatch.issues.some(issue => issue.code === 'custody_window_mismatch'));
});

test('保管证据可导出并离线复核，篡改中继或时间即被识别', t => {
  const ctx = setup(t);
  const east = ctx.relay('east');
  const west = ctx.relay('west');
  emit(ctx, { expiresAt: at(40) });
  const eastProof = acceptConsignment(east, handoff(ctx, 'east', 'alpha'),
    ctx.keys.east.privateKey, at(2)).accepted[0].custody;
  const westProof = acceptConsignment(west, handoff(ctx, 'west', 'alpha', at(3)),
    ctx.keys.west.privateKey, at(4)).accepted[0].custody;
  acceptCustody(ctx.control, eastProof, at(5));
  acceptCustody(ctx.control, westProof, at(6));

  const evidence = exportCustodyEvidence(ctx.control, 'detour', 1, 'alpha');
  assert.deepEqual(evidence.proofs.map(proof => proof.relay), ['east', 'west']);
  const verified = verifyCustodyEvidence(ctx.directory, evidence);
  assert.equal(verified.proofs.length, 2);
  assert.throws(() => exportCustodyEvidence(ctx.control, 'detour', 9, 'alpha'), code('unknown_custody'));

  const tamperedRelay = structuredClone(evidence);
  tamperedRelay.proofs[0].relay = 'west';
  assert.throws(() => verifyCustodyEvidence(ctx.directory, tamperedRelay), code('invalid_signature'));
  // Outer ingestion metadata that contradicts the signed proof is an evidence conflict
  const tamperedTime = structuredClone(evidence);
  tamperedTime.proofs[0].custodyAt = at(1);
  assert.throws(() => verifyCustodyEvidence(ctx.directory, tamperedTime), code('evidence_conflict'));
  const reversedIngestion = structuredClone(evidence);
  reversedIngestion.proofs[0].receivedAt = at(0);
  assert.throws(() => verifyCustodyEvidence(ctx.directory, reversedIngestion), code('evidence_conflict'));
  const forgedSignature = structuredClone(evidence);
  forgedSignature.proofs[0].custody = signed('custody', forgedSignature.proofs[0].custody.body, ctx.keys.west);
  assert.throws(() => verifyCustodyEvidence(ctx.directory, forgedSignature), code('invalid_signature'));
});

test('中继时钟回跳被拒绝，重启后仍按持久化暂存办理', t => {
  const ctx = setup(t, { durable: true });
  let east = ctx.relay('east');
  emit(ctx, { expiresAt: at(40) });
  const consignment = handoff(ctx, 'east', 'alpha');
  acceptConsignment(east, consignment, ctx.keys.east.privateKey, at(5));
  const relayDbPath = join(ctx.root, 'relay-east.sqlite');
  ctx.close(east);
  assert.throws(() => openControl(relayDbPath), code('wrong_database'));
  east = ctx.track(openRelay(relayDbPath));
  assert.throws(() => acceptConsignment(east, consignment, ctx.keys.east.privateKey, at(4)),
    code('clock_regression'));
  const replay = acceptConsignment(east, consignment, ctx.keys.east.privateKey, at(6));
  assert.equal(replay.accepted[0].replayed, true);
  assert.equal(relayPending(east, 'alpha', at(7)).items.length, 1);
});
