import { describe, it, expect, beforeEach } from 'vitest';
import { makeDb } from './setup';
import type { AuthDb } from '../src/lib/auth/db';
import { listUserNotes, upsertUserNote } from '../src/lib/userNotes';

let db: AuthDb;

beforeEach(async () => {
  db = makeDb();
  const now = Date.now();
  await db
    .prepare(`INSERT INTO users (id, email, created_at, updated_at, status) VALUES (?, ?, ?, ?, 'active')`)
    .bind('u1', 'u1@example.com', now, now)
    .run();
});

describe('userNotes data layer', () => {
  it('upserts and deletes personal lecture notes', async () => {
    const res1 = await upsertUserNote(db, {
      userId: 'u1',
      subject: 'DSA',
      lecture: 'L1',
      body: 'Remember master theorem case 2.',
    });
    expect(res1.saved).toBe(true);

    let notes = await listUserNotes(db, 'u1', 'DSA', 'L1');
    expect(notes).toHaveLength(1);
    expect(notes[0].body).toBe('Remember master theorem case 2.');

    await upsertUserNote(db, {
      userId: 'u1',
      subject: 'DSA',
      lecture: 'L1',
      body: 'Updated note text',
    });
    notes = await listUserNotes(db, 'u1', 'DSA', 'L1');
    expect(notes).toHaveLength(1);
    expect(notes[0].body).toBe('Updated note text');

    const del = await upsertUserNote(db, {
      userId: 'u1',
      subject: 'DSA',
      lecture: 'L1',
      body: '   ',
    });
    expect(del.deleted).toBe(true);
    notes = await listUserNotes(db, 'u1', 'DSA', 'L1');
    expect(notes).toHaveLength(0);
  });
});
