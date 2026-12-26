import { journalFor } from '../db/migration/rehearsal-journal.js';

// Used only by the synthetic process-crash tests. No PostgreSQL credentials or data.
const directory = process.argv[2];
if (!directory || !process.send) process.exit(2);
const journal = journalFor(directory);
await journal.start({ databaseOid: '42', schemaOid: '43', migrationChecksum: 'a'.repeat(64) });
process.send('started-record-synced');
process.on('message', () => {});
