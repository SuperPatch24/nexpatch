import test from 'node:test';
import assert from 'node:assert/strict';
import { sendEmail } from '../src/lib/email.js';

test('Brevo recipients never carry an empty name', async () => {
  const saved = { ...process.env };
  delete process.env.ACS_EMAIL_CONNECTION_STRING; delete process.env.EMAIL_SENDER;
  process.env.BREVO_API_KEY = 'x'; process.env.BREVO_SENDER_EMAIL = 'notifications@example.com';
  let body;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (_u, opts) => { body = JSON.parse(opts.body); return { ok: true, json: async () => ({ messageId: 'm1' }) }; };
  try {
    const r = await sendEmail({ to: [{ email: 'a@example.com', name: '' }, 'b@example.com', { email: 'c@example.com', name: 'Cee' }], subject: 's', htmlContent: 'h' });
    assert.equal(r.sent, true);
    assert.deepEqual(body.to, [{ email: 'a@example.com' }, { email: 'b@example.com' }, { email: 'c@example.com', name: 'Cee' }]);
  } finally { globalThis.fetch = realFetch; process.env = saved; }
});

import { storedRecipients } from '../src/lib/email.js';
test('admin recipients are read from JSON text or a legacy array', () => {
  assert.deepEqual(storedRecipients({ recipientsJson: '["a@example.com","b@example.com"]' }), ['a@example.com', 'b@example.com']);
  assert.deepEqual(storedRecipients({ recipients: ['c@example.com'] }), ['c@example.com']);
  assert.deepEqual(storedRecipients({ recipientsJson: 'bad' }), []);
  assert.deepEqual(storedRecipients(null), []);
});
