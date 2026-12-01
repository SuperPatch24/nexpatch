# Table Storage backups

Every table in `store.js` (`ALL_TABLES`) is exported once a day to blob storage by the `tableBackup` timer
(`api/src/functions/backup.js`, `api/src/lib/backup.js`).

## Where they go

| Setting (Function App) | Default | Meaning |
| --- | --- | --- |
| `BACKUP_STORAGE_URL` or `BACKUP_STORAGE_CONNECTION` | the installer storage account (`BLOB_STORAGE_*`) | Storage account for backups. **Use a separate account** so a deleted or damaged account doesn't take its backups with it. |
| `BACKUP_CONTAINER` | `backups` | Container name. |
| `BACKUP_RETENTION_DAYS` | `35` (minimum 7) | Days kept. The newest complete backup is always kept. |

The Function App's managed identity needs **Storage Blob Data Contributor** on the backup account.

Layout:

```
backups/tables/2026-12-01/Tenants.jsonl.gz     one row per line, gzip
backups/tables/2026-12-01/manifest.json        rows, size and SHA-256 per table; "complete": true when all are done
backups/tables/latest.json                     the newest complete manifest
```

## Schedule

The timer runs hourly at :10 UTC. The first run of the UTC day makes that day's backup; if it runs out of time
(8 minutes), the next run carries on with the remaining tables. Once a day is complete, later runs do nothing and
backups older than the retention period are deleted.

Platform super administrators see the last backups in the Admin Center (**Backups**) and can run one now.

## Restore

From a machine signed in with `az login` (your account needs **Storage Table Data Contributor** on the tables and
**Storage Blob Data Reader** on the backups):

```bash
cd api
export TABLES_URL=https://<account>.table.core.windows.net
export BACKUP_STORAGE_URL=https://<backup-account>.blob.core.windows.net
node scripts/restore-tables.mjs --list
node scripts/restore-tables.mjs --day 2026-12-01 --tables Tenants,Members --dry-run
node scripts/restore-tables.mjs --day 2026-12-01 --tables Tenants,Members --yes
```

Rows in the backup replace the current rows with the same keys. Rows created after the backup are left alone.
Restore only the tables you need, and test a restore into a spare storage account now and then.

## Also recommended

On the backup account: turn on blob soft delete (for example 14 days) and, if you can, a time-based immutability
policy on the `backups` container, so backups can't be deleted early by mistake or by an attacker.
