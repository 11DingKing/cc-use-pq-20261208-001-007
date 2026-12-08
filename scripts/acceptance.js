import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const scenario = JSON.parse(readFileSync(new URL('../fixtures/scenario.json', import.meta.url), 'utf8'));
const cli = new URL('../src/cli.js', import.meta.url);
const root = mkdtempSync(join(tmpdir(), 'corridor-acceptance-'));
const time = minute => `2026-12-08T09:${String(minute).padStart(2, '0')}:00.000Z`;

function run(command, ...arguments_) {
  const result = spawnSync(process.execPath, [cli.pathname, command, ...arguments_], { encoding: 'utf8' });
  if (result.error) {
    throw result.error;
  }
  assert.equal(result.status, 0, `${command}: ${result.stderr}`);
  return JSON.parse(result.stdout);
}

function file(name, content) {
  const path = join(root, name + '.json');
  writeFileSync(path, JSON.stringify(content));
  return path;
}

function identity(id) {
  const paths = run('key-create', '--directory', join(root, id));
  const { publicKey } = JSON.parse(readFileSync(paths.publicPath, 'utf8'));
  return { id, publicKey, secret: paths.privatePath };
}

function demo() {
  const stationKeys = new Map();
  const relayKeys = new Map();
  const segments = scenario.segments.map(segment => ({
    id: segment.id,
    stations: segment.stations.map(id => {
      const station = identity(id);
      stationKeys.set(id, station.secret);
      return { id, publicKey: station.publicKey };
    })
  }));
  const source = identity(scenario.issuer.id);
  const relays = scenario.relays.map(id => {
    const relay = identity(id);
    relayKeys.set(id, relay.secret);
    return { id, publicKey: relay.publicKey };
  });
  const controlDb = ['--db', join(root, 'control.sqlite')];
  const directory = file('directory', {
    segments,
    issuers: [{ ...scenario.issuer, publicKey: source.publicKey }],
    relays
  });
  run('control-init', ...controlDb, '--input', directory);
  const panelDb = {};
  for (const station of segments[0].stations) {
    const profile = run('panel-profile', ...controlDb, '--station', station.id);
    panelDb[station.id] = ['--db', join(root, station.id + '.sqlite')];
    run('panel-init', ...panelDb[station.id], '--input', file(station.id + '-profile', profile));
  }
  const relayDb = {};
  for (const relay of relays) {
    const profile = run('relay-profile', ...controlDb, '--relay', relay.id);
    relayDb[relay.id] = ['--db', join(root, relay.id + '.sqlite')];
    run('relay-init', ...relayDb[relay.id], '--input', file(relay.id + '-profile', profile));
  }
  assert.deepEqual(run('relay-directory', ...controlDb).relays.map(relay => relay.id), scenario.relays);

  const topic = 'ridge-detour';
  const target = ['--topic', topic];
  const at = minute => ['--now', time(minute)];
  const command = {
    issuer: source.id,
    audience: { kind: 'segment', id: 'ridge' },
    topic,
    expiresAt: time(55)
  };
  function publish(requestId, minute, action, notice) {
    return run('notice-publish', ...controlDb, '--key', source.secret, ...at(minute),
      '--input', file(requestId, { ...command, requestId, issuedAt: time(minute), action, notice }));
  }
  function pending(station, minute) {
    return run('station-pending', ...controlDb, '--station', station, ...at(minute));
  }
  function receive(station, page, minute) {
    return run('panel-page', ...panelDb[station], ...at(minute), '--key', stationKeys.get(station),
      '--input', file(station + '-page', page));
  }
  function upload(receipts, minute) {
    return run('receipts-import', ...controlDb, ...at(minute), '--input', file('receipts', receipts));
  }

  const first = publish('first-release', 0, 'show', scenario.firstNotice);
  const update = publish('updated-release', 5, 'show', scenario.updatedNotice);
  assert.deepEqual([first.recipients, update.sequence], [2, 2]);
  assert.deepEqual(pending('visitor-centre', 6).items, []);
  const offline = 'north-gate';
  const live = 'village-square';
  const bridge = pending(offline, 6);
  assert.equal(bridge.items.length, 2);
  const readNewest = receive(offline, { ...bridge, items: [bridge.items[1]] }, 8);
  assert.equal(readNewest.receipts.items[0].body.outcome, 'applied');
  const late = receive(offline, { ...bridge, items: [bridge.items[0]] }, 9);
  assert.equal(late.receipts.items[0].body.outcome, 'superseded');
  assert.equal(upload(late.receipts, 10).accepted.length, 1);
  assert.deepEqual(receive(offline, { ...bridge, items: [bridge.items[1]] }, 11).receipts, readNewest.receipts);

  const view = run('panel-display', ...panelDb[offline], ...at(12));
  assert.equal(view.topics[0].notice.severity, 'closure');
  const evidence = run('evidence-export', ...controlDb, ...target, '--sequence', '1', '--station', offline);
  const proof = run('evidence-verify', '--directory', directory, '--input', file('evidence', evidence));
  assert.deepEqual([proof.state, proof.headSequence], ['superseded', 2]);
  assert.equal(upload(readNewest.receipts, 13).accepted[0].replayed, false);

  const clear = publish('clear-release', 15, 'clear', null);
  const onlinePage = pending(live, 16);
  const tampered = structuredClone(onlinePage);
  tampered.items[0].envelope.body.notice.heading = '未经签发的内容';
  const onlineResult = receive(live, tampered, 17);
  assert.deepEqual(onlineResult.rejected.map(item => item.code), ['invalid_signature']);
  assert.equal(onlineResult.receipts.items.length, 2);
  const uploadResult = upload(onlineResult.receipts, 18);
  assert.equal(uploadResult.accepted.length, 2);
  assert.equal(upload(onlineResult.receipts, 19).accepted.every(item => item.replayed), true);
  const status = run('notice-status', ...controlDb, ...target, '--sequence', String(clear.sequence), ...at(20));
  assert.deepEqual(status.counts, { pending: 1, expired: 0, applied: 1, superseded: 0 });
  const liveDisplay = run('panel-display', ...panelDb[live], ...at(20));
  assert.equal(liveDisplay.topics[0].state, 'cleared');
  const offlineStatus = run('station-status', ...controlDb, '--station', offline, ...at(20)).topics[0];
  assert.deepEqual([offlineStatus.desiredSequence, offlineStatus.confirmedSequence], [3, 2]);
  const audit = run('control-audit', ...controlDb);
  assert.deepEqual(audit, { ok: true, releases: 3, deliveries: 6, custody: 0, issues: [] });

  relayDrill({
    run, file, controlDb, panelDb, relayDb, stationKeys, relayKeys,
    source, directory, at, topic, time
  });
  process.stdout.write(JSON.stringify({ topic, clearCounts: status.counts, deliveryEvidence: proof.state,
    affectedDisplay: liveDisplay.topics[0].state, audit }) + '\n');
}

function relayDrill(ctx) {
  const { run, file, controlDb, panelDb, relayDb, stationKeys, relayKeys, source, directory, at } = ctx;
  const station = 'village-square';
  const [east, west] = ['east-relay', 'west-relay'];
  const relayTopic = 'ridge-shuttle-notice';
  const publish = (requestId, minute, action, notice) => run('notice-publish', ...controlDb,
    '--key', source.secret, ...at(minute), '--input', file(requestId, {
      requestId, issuer: source.id, audience: { kind: 'station', id: station },
      topic: relayTopic, issuedAt: ctx.time(minute), expiresAt: ctx.time(50), action, notice
    }));
  const handoff = (relay, minute) => {
    const page = run('relay-handoff', ...controlDb, '--relay', relay,
      '--station', station, '--key', source.secret, ...at(minute));
    const item = page.items.find(entry => entry.envelope.body.topic === relayTopic);
    return { relay: page.relay, station: page.station, items: [item], next: null };
  };
  const accept = (relay, consignment, minute) => run('relay-accept', ...relayDb[relay],
    '--key', relayKeys.get(relay), ...at(minute), '--input', file(`${relay}-${minute}-consignment`, consignment));
  const stripTransport = page => ({ station: page.station, items: page.items, next: page.next });

  // Direct publishing and pickup remain available alongside the relay path
  publish('relay-release', 20, 'show', {
    heading: '接驳车改道', message: '请至村口平台候车。', severity: 'information'
  });
  const directPending = run('station-pending', ...controlDb, '--station', station, ...at(21));
  assert.ok(directPending.items.some(item => item.envelope.body.topic === relayTopic));

  // First relay takes custody of the still-unconfirmed envelope
  const firstConsignment = handoff(east, 21);
  assert.equal(firstConsignment.relay, east);
  const firstAccept = accept(east, firstConsignment, 22);
  assert.equal(firstAccept.accepted[0].replayed, false);
  const eastCustody = firstAccept.accepted[0].custody;
  run('custody-import', ...controlDb, ...at(23), '--input', file('east-custody', eastCustody));

  // A consignment entrusted to east cannot be accepted by west
  const wrongRelay = spawnSync(process.execPath, [cli.pathname, 'relay-accept', ...relayDb[west],
    '--key', relayKeys.get(west), ...at(23), '--input', file('wrong-relay', firstConsignment)],
    { encoding: 'utf8' });
  assert.notEqual(wrongRelay.status, 0);

  // The first relay disconnects before pickup; the desk reroutes via the reachable relay
  const rerouted = handoff(west, 24);
  assert.equal(rerouted.items[0].envelope.signature, firstConsignment.items[0].envelope.signature);
  const westAccept = accept(west, rerouted, 25);
  const westCustody = westAccept.accepted[0].custody;
  run('custody-import', ...controlDb, ...at(26), '--input', file('west-custody', westCustody));

  // The panel collects the item from the second relay and applies it exactly once
  const westPageFull = run('relay-pending', ...relayDb[west], '--station', station, ...at(27));
  const westPage = {
    station,
    items: westPageFull.items.filter(item => item.envelope.body.topic === relayTopic),
    next: null
  };
  const viaWest = run('panel-page', ...panelDb[station], ...at(28), '--key', stationKeys.get(station),
    '--input', file('west-page', stripTransport(westPage)));
  assert.equal(viaWest.receipts.items[0].body.outcome, 'applied');

  // First relay recovers still holding the same envelope; redelivery yields the identical receipt
  const eastPageFull = run('relay-pending', ...relayDb[east], '--station', station, ...at(29));
  const eastPage = {
    station,
    items: eastPageFull.items.filter(item => item.envelope.body.topic === relayTopic),
    next: null
  };
  const viaEast = run('panel-page', ...panelDb[station], ...at(30), '--key', stationKeys.get(station),
    '--input', file('east-page', stripTransport(eastPage)));
  assert.equal(viaEast.receipts.items[0].signature, viaWest.receipts.items[0].signature);

  // Custody proofs are distinct from panel reception: before the receipt, confirmation stays null
  const routesBefore = run('relay-status', ...controlDb, '--station', station, ...at(30));
  const drillTopicBefore = routesBefore.topics.find(item => item.topic === relayTopic);
  assert.equal(drillTopicBefore.confirmed, null);
  assert.deepEqual(drillTopicBefore.custody.map(item => item.relay).sort(), [east, west]);

  // The signed receipt returned through either relay is the panel's real on-site confirmation
  run('receipts-import', ...controlDb, ...at(31), '--input', file('drill-receipts', viaWest.receipts));
  const routesAfter = run('relay-status', ...controlDb, '--station', station, ...at(31));
  const drillTopicAfter = routesAfter.topics.find(item => item.topic === relayTopic);
  assert.equal(drillTopicAfter.confirmed.outcome, 'applied');
  assert.equal(run('notice-status', ...controlDb, '--topic', relayTopic, '--sequence', '1', ...at(31))
    .counts.applied, 1);

  // Materials visible at the relay match the signed announcement, segment and station
  const held = run('relay-held', ...relayDb[east], '--station', station);
  const heldItem = held.items.find(item => item.topic === relayTopic);
  assert.equal(heldItem.heading, '接驳车改道');
  const observation = run('relay-observation', ...relayDb[east], '--digest', heldItem.digest);
  assert.equal(observation.envelope.body.station, station);
  assert.equal(observation.envelope.body.segment, 'ridge');
  assert.equal(observation.handoff.body.relay, east);

  // Custody evidence can be exported and independently re-verified against the directory
  const custodyEvidence = run('custody-evidence-export', ...controlDb,
    '--topic', relayTopic, '--sequence', '1', '--station', station);
  const custodyProofs = custodyEvidence.proofs.map(proof => proof.relay).sort();
  assert.deepEqual(custodyProofs, [east, west]);
  const custodyCheck = run('custody-evidence-verify', '--directory', directory,
    '--input', file('custody-evidence', custodyEvidence));
  assert.equal(custodyCheck.proofs.length, 2);

  // Replaying custody proofs is idempotent and the audit still distinguishes both kinds of evidence
  assert.equal(run('custody-import', ...controlDb, ...at(32),
    '--input', file('east-custody-replay', eastCustody)).replayed, true);
  const finalAudit = run('control-audit', ...controlDb);
  assert.equal(finalAudit.ok, true);
  assert.equal(finalAudit.custody, 2);
  assert.equal(finalAudit.deliveries, 7);
}

try {
  demo();
} finally {
  rmSync(root, { recursive: true, force: true });
}
