import { count, digestText, id, record, requireThat } from './values.js';
import { readEnvelope, readHandoff, readReceipt } from './messages.js';

export function readDeliveryPage(value) {
  record(value, ['station', 'items', 'next'], 'delivery page');
  id(value.station, 'station');
  requireThat(Array.isArray(value.items) && value.items.length <= 256,
    'invalid_input', 'Delivery page must contain at most 256 items');
  let previous = 0;
  for (const item of value.items) {
    record(item, ['cursor', 'envelope'], 'delivery item');
    count(item.cursor, 'cursor', 1);
    requireThat(item.cursor > previous, 'invalid_input', 'Page cursors must be strictly increasing');
    previous = item.cursor;
  }
  requireThat(value.next === null || (value.items.length > 0 && value.next === previous),
    'invalid_input', 'Next cursor must match the last item in a nonempty page');
  return value;
}

export function readReceiptBatch(value) {
  record(value, ['station', 'items'], 'receipt batch');
  id(value.station, 'station');
  requireThat(Array.isArray(value.items) && value.items.length <= 256,
    'invalid_input', 'Receipt batch must contain at most 256 items');
  return value;
}

export function envelopeInPage(item, station) {
  const envelope = readEnvelope(item.envelope);
  requireThat(envelope.body.station === station, 'wrong_recipient', 'Delivery item belongs to a different station');
  return envelope;
}

export function receiptInBatch(value, station) {
  const receipt = readReceipt(value);
  requireThat(receipt.body.station === station, 'wrong_recipient', 'Receipt belongs to a different station');
  return receipt;
}

export function readConsignment(value) {
  record(value, ['relay', 'station', 'items', 'next'], 'consignment');
  id(value.relay, 'relay');
  id(value.station, 'station');
  requireThat(Array.isArray(value.items) && value.items.length > 0 && value.items.length <= 256,
    'invalid_input', 'Consignment must contain between 1 and 256 items');
  let previous = 0;
  const seen = new Set();
  for (const item of value.items) {
    record(item, ['cursor', 'handoff', 'envelope'], 'consignment item');
    count(item.cursor, 'cursor', 1);
    requireThat(item.cursor > previous, 'invalid_input', 'Consignment cursors must be strictly increasing');
    previous = item.cursor;
    const handoff = readHandoff(item.handoff);
    const { body } = handoff;
    requireThat(body.relay === value.relay && body.station === value.station,
      'wrong_recipient', 'Handoff is bound to another relay or station');
    const envelope = readEnvelope(item.envelope);
    digestText(body.envelopeDigest, 'handoff.envelopeDigest');
    requireThat(envelope.body.station === body.station && envelope.body.topic === body.topic
      && envelope.body.sequence === body.sequence,
      'wrong_recipient', 'Handoff does not describe the accompanying envelope');
    requireThat(!seen.has(body.envelopeDigest), 'invalid_input', 'Consignment repeats an envelope');
    seen.add(body.envelopeDigest);
  }
  requireThat(value.next === null || value.next === previous,
    'invalid_input', 'Next cursor must match the last item in the consignment');
  return value;
}

export function consignmentItem(item) {
  return { handoff: readHandoff(item.handoff), envelope: readEnvelope(item.envelope) };
}
