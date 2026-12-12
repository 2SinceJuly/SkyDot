import Database from 'better-sqlite3';
const db = new Database(process.argv[2], { timeout: 0 });
db.exec('BEGIN EXCLUSIVE');
process.stdout.write('locked\n');
// Keep the connection reachable until the parent kills this process. A live
// timer by itself does not prevent SQLite from being finalized by GC.
setInterval(() => {
  if (!db.inTransaction) throw new Error('Resource lock was released early');
}, 1000);
