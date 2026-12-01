// GET/PUT /api/org/state – shared portal settings for the organization (see lib/orgstate.js).
import { app } from '@azure/functions';
import { withUser, HttpError, readJson } from '../lib/http.js';
import { getRow, putRowIf, listRows, audit } from '../lib/store.js';
import { STATE_KEYS, applyPatch, toRow, fromRow } from '../lib/orgstate.js';

const T = 'OrgState';
const out = row => ({ value: fromRow(row), rev: Number(row.rev) || 0, updatedAt: row.updatedAt || '', updatedBy: row.updatedBy || '' });

app.http('orgStateGet', { methods: ['GET'], authLevel: 'anonymous', route: 'org/state',
  handler: withUser(async (_r, _c, user) => {
    const keys = {};
    for (const row of await listRows(T, user.tenantId, 50)) if (STATE_KEYS[row.rowKey]) keys[row.rowKey] = out(row);
    return { keys };
  }, 'viewer') });

// { changes: { key: patch } } -> { keys: { key: { value, rev } } } with each changed setting after the merge.
app.http('orgStatePut', { methods: ['PUT'], authLevel: 'anonymous', route: 'org/state',
  handler: withUser(async (req, _c, user) => {
    const body = await readJson(req);
    const changes = body?.changes && typeof body.changes === 'object' ? body.changes : {};
    const names = Object.keys(changes).filter(k => STATE_KEYS[k]);
    if (!names.length) throw new HttpError(400, 'Nothing to save.');
    // Check every change before writing any, so a bad one doesn't leave the others half saved.
    for (const key of names) { try { applyPatch(key, undefined, changes[key]); } catch (err) { throw new HttpError(400, err.message); } }
    const result = {};
    for (const key of names) {
      // Read, merge, write with the row's ETag; if another admin saved in between, merge again (up to 4 tries).
      for (let attempt = 0; ; attempt++) {
        const row = await getRow(T, user.tenantId, key);
        let value; try { value = applyPatch(key, row ? fromRow(row) : undefined, changes[key]); } catch (err) { throw new HttpError(400, err.message); }
        let fields; try { fields = toRow(value); } catch (err) { throw new HttpError(413, err.message); }
        const next = { ...fields, rev: (Number(row?.rev) || 0) + 1, updatedAt: new Date().toISOString(), updatedBy: user.email || user.userId };
        try {
          await putRowIf(T, user.tenantId, key, next, row?.etag);
          result[key] = { value, rev: next.rev, updatedAt: next.updatedAt, updatedBy: next.updatedBy };
          break;
        } catch (err) {
          if ((err.statusCode === 412 || err.statusCode === 409) && attempt < 3) continue;
          throw err;
        }
      }
    }
    if (names.some(k => changes[k] && Object.prototype.hasOwnProperty.call(changes[k], 'replace')))
      await audit(user.tenantId, user.email || user.userId, 'moved portal settings to the cloud', names.join(', '));
    return { keys: result };
  }, 'admin') });
