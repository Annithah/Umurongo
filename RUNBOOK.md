# Umurongo runbook (pilot 1)

What to do day to day, and when something breaks. Deployment itself is in [DEPLOY.md](DEPLOY.md),
security in [SECURITY.md](SECURITY.md), capacity in [PERFORMANCE.md](PERFORMANCE.md).

## 1. Health

- `GET /api/health` answers `{"ok":true,"db":true}` with 200, or 503 when the database is not reachable.
  Point an uptime monitor at it (every 1 to 5 minutes) and alert the on-call person.
- Admin > Jobs shows the last runs of the SMS outbox, the daily close and the retention job.
  A red row means a failed run; the error is shown.

## 2. Backups

### What is backed up

The whole database: hospitals, departments, staff accounts (password hashes), tickets, visits,
audit log, SMS outbox and job runs. **It contains patient phone numbers for up to 30 days**
(retention), so treat every dump as personal data: store it encrypted, limit who can read it, and
delete it on schedule. With 14 daily dumps a phone number can live up to 44 days in backups;
lower `KEEP` if the hospital's policy needs it.

### Taking a backup

```sh
# Uses DATABASE_URL from the environment, or Umurongo_backend/.env
npm run db:backup -- --verify

# Production: the external connection string from the Render dashboard (Database > Connect)
DATABASE_URL="postgresql://...render.com/umurongo?sslmode=require" \
BACKUP_DIR="D:/umurongo-backups" KEEP=14 npm run db:backup -- --verify
```

- Writes `umurongo-<db>-<UTC timestamp>.dump` (pg_dump custom format, compressed) to `BACKUP_DIR`
  (default `./backups`, ignored by git).
- `--verify` checks with `pg_restore --list` that the file can be read back. Exit code 0 only on success.
- Keeps the newest `KEEP` dumps (default 14) and deletes older ones.
- The password is passed in `PGPASSWORD`, never on the command line.
- Needs `pg_dump` and `pg_restore` of the server's major version or newer (PostgreSQL 18 client
  tools here; found in `C:/Program Files/PostgreSQL/<v>/bin`, on PATH, or in `PG_BIN`).

### Schedule

Run it once a day after the daily close (for example 21:00 Kigali time), and copy the file off
the machine (encrypted drive or cloud storage with access control).

- Windows Task Scheduler: action `npm.cmd`, arguments `run db:backup -- --verify`, start in the repo
  folder, with `DATABASE_URL` and `BACKUP_DIR` set for the task user.
- Linux cron: `0 19 * * * cd /srv/umurongo && DATABASE_URL=... npm run db:backup -- --verify >> backup.log 2>&1` (19:00 UTC = 21:00 Kigali).

**Render's free PostgreSQL plan has no automatic backups and expires after a trial period (check
Render's current terms). For the real pilot, use a paid plan with daily backups or point-in-time
recovery, and keep this dump as a second, independent copy.**

## 3. Restore test (do it once a month, and after any change to the backup set-up)

A backup that was never restored is not a backup. This exact procedure was run on 2026-11-19
against the dev database; restored row counts matched the source for every table.

```sh
# 1. Connection for the client tools (PostgreSQL server of the backups)
export PGHOST=localhost PGPORT=5433 PGUSER=umurongo PGPASSWORD=...

# 2. Restore the newest dump into a scratch database
createdb umurongo_restore_check
pg_restore --no-owner --no-privileges --exit-on-error -d umurongo_restore_check backups/umurongo-umurongo-<stamp>.dump

# 3. Compare row counts with the source (should be identical, or the source a little ahead)
Q='SELECT (SELECT count(*) FROM "Hospital"), (SELECT count(*) FROM "Staff"), (SELECT count(*) FROM "Ticket"), (SELECT count(*) FROM "Journey"), (SELECT count(*) FROM "AuditLog"), (SELECT count(*) FROM _prisma_migrations)'
psql -d umurongo -tAc "$Q"
psql -d umurongo_restore_check -tAc "$Q"

# 4. The schema is complete: Prisma sees every migration as applied
(cd Umurongo_backend && DATABASE_URL="postgresql://umurongo:...@localhost:5433/umurongo_restore_check" npx prisma migrate status)   # "Database schema is up to date!"

# 5. Optional: start the API against it and open /api/health and a patient link
# 6. Clean up
dropdb umurongo_restore_check
```

Write the date, the dump file and the result in the pilot log.

## 4. Restore in production (data loss or corruption)

1. **Stop writes.** Suspend the API service in Render (or scale it to 0) so no screen writes during
   the restore. Tell reception to note new arrivals on paper; patients keep their paper ticket number.
2. **Keep the broken state.** Take a backup of the current database first (`npm run db:backup`), even
   if it looks broken. It may hold the newest records.
3. **Restore** into the production database (all tables are dropped and recreated from the dump):
   ```sh
   DATABASE_URL="<production external URL>" # for reference
   pg_restore --clean --if-exists --no-owner --no-privileges --exit-on-error -d "<production external URL>" <dump file>
   ```
   Or restore into a new Render database and point the API's `DATABASE_URL` at it (safer, and the
   old one stays for investigation).
4. **Migrate** in case the code is newer than the dump: `npm run db:deploy -w @umurongo/api` with the
   production `DATABASE_URL`.
5. **Start the API**, check `/api/health`, sign in as admin, open the queue board and the TV.
   Every screen reconnects by itself within about 10 seconds (see PERFORMANCE.md).
6. **Re-enter** the walk-ins registered on paper during the outage.
7. **Record** what happened in the pilot log: time of loss, dump used, data lost between the dump and the incident.

Recovery point: up to 24 hours of data with daily dumps (use the platform's point-in-time
recovery for less). Recovery time: about 15 minutes for the pilot's data size (a dump of 30 days
of data is under 1 MB and restores in seconds).

## 5. Common incidents

| Symptom | Likely cause | What to do |
| --- | --- | --- |
| Screens show "Reconnecting..." | API restarting, or the network | Wait 10 to 20 s. Screens rejoin and refetch by themselves. If it lasts, check `/api/health` and the Render logs. |
| `/api/health` returns 503 | Database down or unreachable | Check the Render database status. Locally: `npm run db:start`. |
| SMS not arriving | Provider down, no credit, or wrong sender ID | Admin > SMS outbox shows status and error per message. Failed messages are retried with backoff (5 attempts). Patients can always follow their QR link. |
| Delivery reports not updating | Webhook secret mismatch | The provider must call `/api/sms/delivery` with `?secret=` or the `x-webhook-secret` header equal to `SMS_WEBHOOK_SECRET`. |
| Queue not emptied at closing time | Daily close job not running | Admin > Jobs > daily close > Run. It only closes departments past their closing time. |
| "Too many attempts" at sign-in | Rate limit (10 per minute per IP, 5 per account) | Wait a minute. Repeated cases: someone is guessing passwords; check the audit log. |
| A staff member left | | Admin > Staff > deactivate. Takes effect on their next request, even with a valid session. |

## 6. Secrets

| Secret | Where | Rotation |
| --- | --- | --- |
| `JWT_SECRET` (32+ characters in production) | Render env | Change it to sign everyone out at once (e.g. a lost staff phone with an open session). |
| `SMS_WEBHOOK_SECRET` | Render env and the SMS provider's callback URL | Change both together. |
| `AT_API_KEY` | Render env | Rotate in the Africa's Talking dashboard, then update Render. |
| Database password | Render | Managed by Render. Backups need the external connection string; keep it out of scripts and chat. |

Never commit `.env` files (they are in `.gitignore`).

## 7. Load test

`npm run load:test` re-seeds the **test** database (`TEST_DATABASE_URL`), starts its own API on
port 4100 and simulates a busy pilot morning. See PERFORMANCE.md for what it measures and the
latest results. Never point it at production.
