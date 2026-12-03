// Deadlock check for POST /resume/vote (OAS-403).
//
// Plays the resume review of a whole class straight against MySQL: 8 groups of
// 4, every student voting on resumes 1 to 10 at once, each vote on its own
// pooled connection, exactly as concurrent requests reach the API. It runs the
// vote write the API used before the fix (`old`) and the one it uses now
// (`new`), and counts the ER_LOCK_DEADLOCK errors each produces.
//
//   node .local/tests/races/resumeVoteDeadlock.mjs [old|new|both] [rounds]
//
// It needs only MySQL. It writes under class 990403, inside the race range
// (.local/tests/README.md), and deletes its rows before and after.

import { createRequire } from 'node:module';
import path from 'node:path';
import { ROOT, loadConfig } from '../lib/env.mjs';

const mysql = createRequire(path.join(ROOT, 'api/package.json'))('mysql2/promise');
const { VOTE_READ_SQL, VOTE_UPSERT_SQL } = createRequire(path.join(ROOT, 'api/package.json'))(
  './dist/controller/resume.controller.js'
);

const CLASS = 990403;
const GROUPS = 8;
const PER_GROUP = 4;
const RESUMES = 10;
const [mode = 'both', roundsArg = '5'] = process.argv.slice(2);
const ROUNDS = Number(roundsArg);

// The statement submitVote ran before OAS-403: the group's flag read inside the
// INSERT, which takes shared next-key locks on the group's rows for the resume.
const OLD_SQL = `INSERT INTO Resume (student_id, group_id, class, timespent, resume_number, vote, checked)
  SELECT ?, ?, ?, ?, ?, ?, COALESCE(MAX(checked), 0)
  FROM Resume WHERE group_id = ? AND class = ? AND resume_number = ?
  ON DUPLICATE KEY UPDATE timespent = VALUES(timespent), vote = VALUES(vote)`;

async function oldVote(pool, v) {
  await pool.query(OLD_SQL, [
    v.student,
    v.group,
    CLASS,
    5,
    v.resume,
    v.vote,
    v.group,
    CLASS,
    v.resume,
  ]);
}

// What submitVote runs now: the same two statements, from the controller.
async function newVote(pool, v) {
  const [read] = await pool.query(VOTE_READ_SQL, [
    v.student,
    v.group,
    CLASS,
    v.resume,
    v.group,
    CLASS,
    v.resume,
  ]);
  await pool.query(VOTE_UPSERT_SQL, [
    v.student,
    v.group,
    CLASS,
    5,
    v.resume,
    v.vote,
    read[0]?.checked ?? 0,
  ]);
}

async function cleanup(pool) {
  await pool.query('DELETE FROM Resume WHERE class = ?', [CLASS]);
  await pool.query('DELETE FROM Users WHERE class = ?', [CLASS]);
}

async function run(pool, label, vote, students) {
  let deadlocks = 0;
  let otherErrors = 0;
  let writes = 0;
  for (let round = 1; round <= ROUNDS; round++) {
    await pool.query('DELETE FROM Resume WHERE class = ?', [CLASS]);
    // Every student walks the 10 resumes in order, all students at once: the
    // same shape as the load test's resume review, minus the HTTP.
    await Promise.all(
      students.map(async (s) => {
        for (let resume = 1; resume <= RESUMES; resume++) {
          writes++;
          try {
            await vote(pool, { ...s, resume, vote: (s.student + resume) % 2 ? 'yes' : 'no' });
          } catch (error) {
            if (error.code === 'ER_LOCK_DEADLOCK') deadlocks++;
            else {
              otherErrors++;
              console.error(`  ${label}: ${error.code ?? error.message}`);
            }
          }
        }
      })
    );
    const [[{ n }]] = await pool.query('SELECT COUNT(*) AS n FROM Resume WHERE class = ?', [CLASS]);
    console.log(`  ${label} round ${round}: ${n}/${students.length * RESUMES} vote rows written`);
  }
  console.log(
    `${label}: ${writes} votes, ${deadlocks} ER_LOCK_DEADLOCK, ${otherErrors} other errors`
  );
  return deadlocks + otherErrors;
}

const { databaseUrl } = loadConfig();
const pool = mysql.createPool({
  uri: databaseUrl,
  connectionLimit: GROUPS * PER_GROUP,
});

try {
  await cleanup(pool);
  const students = [];
  for (let g = 1; g <= GROUPS; g++) {
    for (let m = 1; m <= PER_GROUP; m++) {
      const email = `race-vote-${g}-${m}@example.test`;
      const [r] = await pool.query(
        "INSERT INTO Users (email, affiliation, class, group_id) VALUES (?, 'student', ?, ?)",
        [email, CLASS, g]
      );
      students.push({ student: r.insertId, group: g });
    }
  }
  console.log(
    `${GROUPS} groups of ${PER_GROUP}, ${RESUMES} resumes each, ${ROUNDS} rounds, ${students.length} connections`
  );

  let newFailures = 0;
  if (mode === 'old' || mode === 'both') await run(pool, 'old', oldVote, students);
  if (mode === 'new' || mode === 'both') newFailures = await run(pool, 'new', newVote, students);
  process.exitCode = newFailures ? 1 : 0;
} finally {
  await cleanup(pool);
  await pool.end();
}
