import { describe, it, expect, beforeEach } from 'vitest';
import { makeDb } from './setup';
import type { AuthDb } from '../src/lib/auth/db';
import { getRevisionProgress, setRevisionProgressItems } from '../src/lib/revisionProgress';

let db: AuthDb;

beforeEach(async () => {
  db = makeDb();
  const now = Date.now();
  await db
    .prepare(`INSERT INTO users (id, email, created_at, updated_at, status) VALUES (?, ?, ?, ?, 'active')`)
    .bind('u1', 'u1@example.com', now, now)
    .run();
});

describe('revisionProgress data layer', () => {
  it('stores, updates, and retrieves checked revision cards per subject', async () => {
    await setRevisionProgressItems(db, 'u1', 'DSA', [
      { cardKey: 'L1::0', checked: true },
      { cardKey: 'L1::1', checked: true },
    ]);

    let checked = await getRevisionProgress(db, 'u1', 'DSA');
    expect(checked).toEqual({ 'L1::0': true, 'L1::1': true });

    await setRevisionProgressItems(db, 'u1', 'DSA', [{ cardKey: 'L1::0', checked: false }]);
    checked = await getRevisionProgress(db, 'u1', 'DSA');
    expect(checked).toEqual({ 'L1::1': true });
  });
});
