import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readConsignment } from '../src/wire/bundle.js';
import { readCustody, readHandoff } from '../src/wire/messages.js';
import { fingerprint, signBody, signer, verifySigned } from '../src/wire/signing.js';
import { at, code, emit, queued, setup, signed } from './support.js';

function handoffBody(envelope, relay) {
  const { body } = envelope;
  return {
    version: 1,
    issuer: body.issuer,
    relay,
    station: body.station,
    segment: body.segment,
    topic: body.topic,
    sequence: body.sequence,
    envelopeDigest: fingerprint(envelope),
    issuedAt: body.issuedAt,
    expiresAt: body.expiresAt
  };
}

function custodyBody(envelope, relay, custodyAt = at(1)) {
  return {
    version: 1,
    relay,
    station: envelope.body.station,
    topic: envelope.body.topic,
    sequence: envelope.body.sequence,
    envelopeDigest: fingerprint(envelope),
    custodyAt
  };
}

test('交接件与保管证明按独立用途签名，字段缺失或越界被拒', t => {
  const ctx = setup(t);
  emit(ctx);
  const [envelope] = queued(ctx);
  const handoff = signed('handoff', handoffBody(envelope, 'east'), ctx.keys.desk);
  assert.equal(readHandoff(handoff).body.relay, 'east');

  // Signing contexts are not interchangeable: the handoff signature only verifies under 'handoff'
  const wrongContext = signBody('notice', handoffBody(envelope, 'east'),
    signer(ctx.keys.desk.privateKey, ctx.keys.desk.publicKey));
  assert.throws(() => verifySigned('handoff', wrongContext, ctx.keys.desk.publicKey),
    code('invalid_signature'));
  verifySigned('handoff', handoff, ctx.keys.desk.publicKey);
  // A handoff-context document cannot even be parsed as a custody receipt (different body fields)
  assert.throws(() => readCustody(handoff), code('invalid_input'));

  const custody = signed('custody', custodyBody(envelope, 'east'), ctx.keys.east);
  assert.equal(readCustody(custody).body.envelopeDigest, fingerprint(envelope));

  const badHandoff = { ...handoff, body: { ...handoff.body, relay: 'BAD RELAY' } };
  assert.throws(() => readHandoff(badHandoff), code('invalid_input'));
  const badCustody = { ...custody, body: { ...custody.body, custodyAt: 'not-a-time' } };
  assert.throws(() => readCustody(badCustody), code('invalid_input'));
  const nonPositive = signed('handoff', { ...handoffBody(envelope, 'east'), expiresAt: envelope.body.issuedAt },
    ctx.keys.desk);
  assert.throws(() => readHandoff(nonPositive), code('invalid_input'));
});

test('交接页必须同中继同站点、游标严格递增且指纹唯一', t => {
  const ctx = setup(t);
  emit(ctx);
  emit(ctx, { requestId: 'second', issuedAt: at(1), expiresAt: at(40) }, at(1));
  const envelopes = queued(ctx, 'alpha', at(2));
  const items = envelopes.map((envelope, index) => ({
    cursor: index + 1,
    handoff: signed('handoff', handoffBody(envelope, 'east'), ctx.keys.desk),
    envelope
  }));
  const page = { relay: 'east', station: 'alpha', items, next: null };
  assert.equal(readConsignment(page).items.length, 2);

  const empty = { ...page, items: [] };
  assert.throws(() => readConsignment(empty), code('invalid_input'));
  const wrongRelay = structuredClone(page);
  wrongRelay.relay = 'west';
  assert.throws(() => readConsignment(wrongRelay), code('wrong_recipient'));
  const wrongStation = structuredClone(page);
  wrongStation.station = 'beta';
  assert.throws(() => readConsignment(wrongStation), code('wrong_recipient'));
  const badCursor = structuredClone(page);
  badCursor.items[1].cursor = badCursor.items[0].cursor;
  assert.throws(() => readConsignment(badCursor), code('invalid_input'));
  const duplicate = structuredClone(page);
  duplicate.items[1] = { ...duplicate.items[0], cursor: 2 };
  assert.throws(() => readConsignment(duplicate), code('invalid_input'));
  const brokenNext = { ...page, next: 99 };
  assert.throws(() => readConsignment(brokenNext), code('invalid_input'));
});

test('交接页引用的信封与交接描述不一致时被识别', t => {
  const ctx = setup(t);
  emit(ctx);
  const [envelope] = queued(ctx);
  const mismatched = {
    relay: 'east',
    station: 'alpha',
    next: null,
    items: [{
      cursor: 1,
      handoff: signed('handoff', handoffBody(envelope, 'east'), ctx.keys.desk),
      envelope: queued(ctx, 'beta')[0]
    }]
  };
  assert.throws(() => readConsignment(mismatched), code('wrong_recipient'));
});
