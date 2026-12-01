// Table Storage backups (lib/backup.js): a timer, and the Admin Center view.
import { app } from '@azure/functions';
import { withUser, HttpError } from '../lib/http.js';
import { platformRole } from '../lib/platform.js';
import { audit, ALL_TABLES } from '../lib/store.js';
import { runBackup, listBackups, separateAccount, RETENTION_DAYS, BACKUP_CONTAINER } from '../lib/backup.js';

// Hourly at :10. The first run after midnight UTC backs up the day; later runs finish anything left, or do nothing.
app.timer('tableBackup', { schedule: '0 10 * * * *', handler: async (_t, context) => {
  const m = await runBackup({ log: s => context.log(s) });
  if (!m.skipped) context.log(`Backup ${m.day}: ${m.complete ? 'complete' : 'partial'}, ${m.rows} rows, ${Math.round((m.bytes || 0) / 1024)} KB`);
} });

const requireSuper = user => { if (platformRole(user) !== 'superadmin') throw new HttpError(403, 'Only platform super administrators can see or run backups.'); };

// GET /api/platform/backups
app.http('platformBackups', { methods: ['GET'], authLevel: 'anonymous', route: 'platform/backups', handler: withUser(async (_r, _c, user) => {
  requireSuper(user);
  return { backups: await listBackups(), tables: ALL_TABLES.length, retentionDays: RETENTION_DAYS, container: BACKUP_CONTAINER, separateAccount: separateAccount() };
}, 'any') });

// POST /api/platform/backups/run – back up today now (about three minutes at most; a later run finishes the rest).
app.http('platformBackupRun', { methods: ['POST'], authLevel: 'anonymous', route: 'platform/backups/run', handler: withUser(async (_r, ctx, user) => {
  requireSuper(user);
  const log = [];
  const m = await runBackup({ budgetMs: 180e3, log: s => { log.push(s); ctx.log(s); } });
  await audit('global', user.email || user.userId, 'backup.run', `${m.day}: ${m.skipped ? 'already complete' : m.complete ? 'complete' : 'partial'}`);
  return { day: m.day, complete: !!m.complete, skipped: !!m.skipped, rows: m.rows || 0, bytes: m.bytes || 0, log };
}, 'any') });
