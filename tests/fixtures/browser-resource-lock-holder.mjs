import Database from 'better-sqlite3';
const db = new Database(process.argv[2], { timeout: 0 });
db.exec('BEGIN EXCLUSIVE');
process.stdout.write('locked\n');
// Keep the native connection reachable after this ES module finishes loading.
setInterval(() => {
  if (!db.inTransaction) throw new Error('The fixture lost its transaction');
}, 1000);
