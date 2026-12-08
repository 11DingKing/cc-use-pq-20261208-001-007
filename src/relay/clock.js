import { requireThat } from '../wire/values.js';

export function advanceRelayClock(db, now) {
  const previous = db.prepare('SELECT last_seen FROM relay_clock WHERE singleton = 1').get();
  requireThat(!previous || now >= previous.last_seen, 'clock_regression',
    'Relay clock moved before its latest accepted custody or pickup time');
  db.prepare(`
    INSERT INTO relay_clock VALUES (1, ?)
    ON CONFLICT(singleton) DO UPDATE SET last_seen = excluded.last_seen
    WHERE excluded.last_seen > relay_clock.last_seen
  `).run(now);
}
