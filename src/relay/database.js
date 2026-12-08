import { configTable, connect, installConfig } from '../storage.js';
import { distinctList, id, record, requireThat } from '../wire/values.js';
import { fingerprint, publicKey } from '../wire/signing.js';

const schema = configTable + `
  CREATE TABLE relay_clock (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    last_seen TEXT NOT NULL
  ) STRICT;

  CREATE TABLE consignments (
    handoff_digest TEXT PRIMARY KEY,
    issuer TEXT NOT NULL,
    station TEXT NOT NULL,
    segment TEXT NOT NULL,
    topic TEXT NOT NULL,
    sequence INTEGER NOT NULL CHECK (sequence > 0),
    cursor INTEGER NOT NULL,
    issued_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    custody_at TEXT,
    document TEXT NOT NULL
  ) STRICT;

  CREATE TABLE held_items (
    ordinal INTEGER PRIMARY KEY AUTOINCREMENT,
    station TEXT NOT NULL,
    envelope_digest TEXT NOT NULL UNIQUE,
    topic TEXT NOT NULL,
    sequence INTEGER NOT NULL CHECK (sequence > 0),
    cursor INTEGER NOT NULL,
    envelope TEXT NOT NULL,
    handoff_digest TEXT NOT NULL,
    received_at TEXT NOT NULL
  ) STRICT;

  CREATE INDEX held_station_order ON held_items(station, ordinal);
`;

export function openRelay(path) {
  return connect(path, 103, schema);
}

export function initRelay(db, value) {
  record(value, ['relay', 'issuers'], 'relay registration');
  record(value.relay, ['id', 'publicKey'], 'relay');
  id(value.relay.id, 'relay.id');
  publicKey(value.relay.publicKey);
  const keys = new Set([value.relay.publicKey]);
  distinctList(value.issuers, 'issuers', 128, issuer => {
    record(issuer, ['id', 'publicKey'], 'issuer');
    id(issuer.id, 'issuer.id');
    publicKey(issuer.publicKey);
    requireThat(!keys.has(issuer.publicKey), 'duplicate_identity', 'Relay identities must have distinct keys');
    keys.add(issuer.publicKey);
    return issuer.id;
  });
  const issuers = [...value.issuers].sort((left, right) => left.id < right.id ? -1 : Number(left.id > right.id));
  const pinned = { relay: value.relay, issuers };
  return installConfig(db, pinned, fingerprint(pinned));
}
