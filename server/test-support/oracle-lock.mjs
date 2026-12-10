import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

export async function sessionId(sql) {
  const [row] = await sql.all("SELECT SYS_CONTEXT('USERENV','SID') AS sid FROM dual");
  return Number(row.sid);
}

export async function waitForRowLock(db, blocker, waiter) {
  await db.transaction(async (sql) => {
    const deadline = performance.now() + 5_000;
    do {
      const [blocked] = await sql.all(
        `SELECT sid FROM v$session WHERE sid=:waiter AND blocking_session=:blocker
        AND blocking_session_status='VALID' AND state='WAITING' AND event='enq: TX - row lock contention'`,
        { blocker, waiter },
      );
      if (blocked) return;
      await delay(25);
    } while (performance.now() < deadline);
    assert.fail(`Oracle session ${waiter} did not wait for a row lock held by session ${blocker}`);
  });
}
