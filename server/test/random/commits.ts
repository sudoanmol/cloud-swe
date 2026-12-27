// Tells of each write that the server has made for good, so that a test can end it right there.

import { Database, type Statement } from 'bun:sqlite';

// oxlint-disable-next-line typescript/unbound-method -- each is called with the database that it is asked of.
const { prepare, query, transaction, run } = Database.prototype;

let watched: { db: Database; changes: () => number; known: number; committed: () => void } | undefined;

/** Calls `committed` right after each write that `db` has made for good, before the code that made it goes on. */
export function onCommit(db: Database, committed: () => void) {
  const total = prepare.call(db, 'SELECT total_changes() AS n');
  const changes = () => (total.get() as { n: number }).n;
  watched = { db, changes, known: changes(), committed };
}

export function ignoreCommits() {
  watched = undefined;
}

function look(db: Database) {
  if (watched?.db !== db || db.inTransaction) return;
  const now = watched.changes();
  if (now === watched.known) return;
  watched.known = now;
  watched.committed();
}

/** Does the same as `work`, and then looks for a write. */
const looking =
  <Given extends unknown[], Result>(db: Database, work: (...given: Given) => Result) =>
  (...given: Given) => {
    const result = work(...given);
    look(db);

    return result;
  };

// A statement has its methods on itself, and `query` gives the same one again.
const known = new WeakSet<Statement>();

function told(db: Database, statement: Statement) {
  if (known.has(statement)) return statement;
  known.add(statement);
  for (const name of ['run', 'get', 'all'] as const)
    Object.assign(statement, {
      [name]: looking(db, statement[name].bind(statement) as (...values: unknown[]) => unknown),
    });

  return statement;
}

Object.assign(Database.prototype, {
  prepare(this: Database, ...given: Parameters<typeof prepare>) {
    return told(this, prepare.apply(this, given));
  },
  query(this: Database, sql: string) {
    return told(this, query.call(this, sql));
  },
  run(this: Database, ...given: Parameters<typeof run>) {
    return looking(this, run.bind(this))(...given);
  },
  transaction(this: Database, work: (...given: unknown[]) => unknown) {
    const whole = transaction.call(this, work);
    const { deferred, immediate, exclusive } = whole;

    return Object.assign(looking(this, whole), {
      deferred: looking(this, deferred),
      immediate: looking(this, immediate),
      exclusive: looking(this, exclusive),
    });
  },
});
