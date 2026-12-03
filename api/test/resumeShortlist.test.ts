import { describe, expect, it } from 'vitest';
import type { Pool } from 'mysql2';
import type { Response } from 'express';
import {
  ResumeController,
  VOTE_READ_SQL,
  VOTE_UPSERT_SQL,
} from '../src/controller/resume.controller';
import type { AuthRequest } from '../src/models/AuthRequest';
import { fakeScreens } from './fakeScreens';

// `checked` is the group's shortlist flag, stored on every vote row. A vote row
// created after the group shortlisted a resume used to start at 0, and the
// group page then un-ticked the resume for everyone. New rows must carry the
// group's current flag (CU-3), read before the INSERT so the INSERT takes no
// shared gap locks (OAS-403).

type Call = { sql: string; params: unknown[] };

function fakeRes() {
  const out: { status: number; body: unknown } = { status: 200, body: undefined };
  const res = {
    status(code: number) {
      out.status = code;
      return res;
    },
    json(body: unknown) {
      out.body = body;
      return res;
    },
  };
  return { res: res as unknown as Response, out };
}

function fakeIo() {
  const emits: { room: string; event: string; payload: unknown }[] = [];
  const io = {
    to: (room: string) => ({
      emit: (event: string, payload: unknown) => emits.push({ room, event, payload }),
    }),
  };
  return { io, emits };
}

// `read` is the row VOTE_READ_SQL returns. `fail` names a statement to throw on.
function fakeDb(read: { oldVote: string | null; checked: number }, fail?: string) {
  const calls: Call[] = [];
  const db = {
    promise: () => ({
      query: async (sql: string, params: unknown[]) => {
        calls.push({ sql, params });
        if (sql === fail) {
          throw Object.assign(new Error('Deadlock found'), { code: 'ER_LOCK_DEADLOCK' });
        }
        return [sql === VOTE_READ_SQL ? [read] : { affectedRows: 1 }, []];
      },
    }),
  } as unknown as Pool;
  return { db, calls };
}

const BODY = {
  student_id: 9,
  group_id: 1,
  class: 42,
  timespent: 30,
  resume_number: 3,
  vote: 'yes',
};

async function vote(db: Pool, body: Record<string, unknown> = BODY) {
  const { io, emits } = fakeIo();
  const { res, out } = fakeRes();
  await new ResumeController(db, io as never, fakeScreens().screens).submitVote(
    { body } as AuthRequest,
    res
  );
  return { out, emits };
}

describe('submitVote', () => {
  it('copies the group current shortlist flag into a new vote row', async () => {
    const { db, calls } = fakeDb({ oldVote: null, checked: 1 });

    const { out } = await vote(db);

    expect(out.status).toBe(200);
    const read = calls.find((c) => c.sql === VOTE_READ_SQL)!;
    // The previous vote is this student's; the flag is this group's, in this
    // class, for this resume.
    expect(read.params).toEqual([9, 1, 42, 3, 1, 42, 3]);
    expect(read.sql).toMatch(
      /COALESCE\(MAX\(checked\), 0\) FROM Resume\s+WHERE group_id = \? AND class = \? AND resume_number = \?/
    );
    const insert = calls.find((c) => c.sql === VOTE_UPSERT_SQL)!;
    expect(insert.params).toEqual([9, 1, 42, 30, 3, 'yes', 1]);
  });

  it('starts at 0 when the group has no rows for the resume yet', async () => {
    const { db, calls } = fakeDb({ oldVote: null, checked: 0 });

    await vote(db);

    expect(calls.find((c) => c.sql === VOTE_UPSERT_SQL)!.params.at(-1)).toBe(0);
  });

  it('reads once, then writes with VALUES, not INSERT ... SELECT', async () => {
    const { db, calls } = fakeDb({ oldVote: null, checked: 0 });

    await vote(db);

    // Two round trips per vote, as before the fix: a vote burst from a whole
    // class must not ask the pool for more connections than it used to.
    expect(calls.map((c) => c.sql)).toEqual([VOTE_READ_SQL, VOTE_UPSERT_SQL]);
    // An INSERT that reads Resume takes shared gap locks on the group's rows,
    // which is what deadlocked two teammates' first votes.
    expect(VOTE_UPSERT_SQL).toMatch(/VALUES \(\?, \?, \?, \?, \?, \?, \?\)/);
    expect(VOTE_UPSERT_SQL).not.toMatch(/SELECT/i);
    // A re-vote must not overwrite the row's flag.
    expect(VOTE_UPSERT_SQL).not.toMatch(/UPDATE[^;]*checked\s*=/);
    // The read is a plain SELECT: FOR SHARE or FOR UPDATE would lock again.
    expect(VOTE_READ_SQL).not.toMatch(/FOR (SHARE|UPDATE)|LOCK IN SHARE MODE/i);
  });

  it('tells the group, with the previous vote', async () => {
    const { db } = fakeDb({ oldVote: 'no', checked: 0 });

    const { out, emits } = await vote(db);

    expect(out.status).toBe(200);
    expect(emits).toEqual([
      {
        room: 'group_1_class_42',
        event: 'voteUpdated',
        payload: { resume_number: 3, oldVote: 'no', newVote: 'yes', student_id: 9 },
      },
    ]);
  });

  it("reports a first vote's previous vote as 'unanswered'", async () => {
    const { db } = fakeDb({ oldVote: null, checked: 0 });

    const { emits } = await vote(db);

    expect(emits[0].payload).toMatchObject({ oldVote: 'unanswered' });
  });

  it('answers 500 and tells nobody when the write fails', async () => {
    const { db } = fakeDb({ oldVote: null, checked: 0 }, VOTE_UPSERT_SQL);

    const { out, emits } = await vote(db);

    expect(out.status).toBe(500);
    expect(out.body).toEqual({ error: 'Database error' });
    expect(emits).toEqual([]);
  });

  it('answers 500 without writing when the read fails', async () => {
    const { db, calls } = fakeDb({ oldVote: null, checked: 0 }, VOTE_READ_SQL);

    const { out, emits } = await vote(db);

    // Writing without the flag could un-tick a shortlisted resume (CU-3).
    expect(out.status).toBe(500);
    expect(calls.some((c) => c.sql === VOTE_UPSERT_SQL)).toBe(false);
    expect(emits).toEqual([]);
  });

  it('answers 400 without touching the database when a field is missing', async () => {
    const { db, calls } = fakeDb({ oldVote: null, checked: 0 });

    const { out } = await vote(db, { ...BODY, vote: undefined });

    expect(out.status).toBe(400);
    expect(calls).toEqual([]);
  });
});
