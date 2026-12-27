// ServiceNow and Jira tickets for problems that need someone: a failed publish, a paused rollout, a missed fix
// deadline. Pure helpers; lib/notify.js sends them. Passwords and API tokens are stored server side and never sent
// back to the page.
const yes = v => v === true || v === 'true';
const clean = (v, n = 200) => String(v ?? '').trim().slice(0, n);
export const TICKET_EVENTS = Object.freeze({ publishFailed: 'A publish fails', rolloutPaused: 'A safe rollout pauses', slaMissed: 'A vulnerability misses its fix deadline' });

export function instanceProblem(kind, host) {
  const h = String(host || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  if (kind === 'servicenow' && !/^[a-z0-9-]+\.service-now\.com$/.test(h)) return { host: '', why: 'Use your ServiceNow address, for example contoso.service-now.com.' };
  if (kind === 'jira' && !/^[a-z0-9-]+\.atlassian\.net$/.test(h)) return { host: '', why: 'Use your Jira Cloud address, for example contoso.atlassian.net.' };
  return { host: h, why: '' };
}

// prev: the saved settings, so a secret left empty (or masked) keeps the stored one.
export function cleanTickets(b = {}, prev = {}) {
  const errors = [], out = { events: {}, servicenow: { enabled: false }, jira: { enabled: false } };
  for (const k of Object.keys(TICKET_EVENTS)) out.events[k] = b.events && k in b.events ? yes(b.events[k]) : true;
  const sn = b.servicenow || {}, psn = prev.servicenow || {};
  if (yes(sn.enabled)) {
    const { host, why } = instanceProblem('servicenow', sn.instance);
    const password = sn.password ? clean(sn.password, 300) : psn.password || '';
    if (why) errors.push(why); else if (!clean(sn.user) || !password) errors.push('ServiceNow needs a user name and password for an integration user.');
    else out.servicenow = { enabled: true, instance: host, user: clean(sn.user, 120), password, assignmentGroup: clean(sn.assignmentGroup, 120), urgency: ['1', '2', '3'].includes(String(sn.urgency)) ? String(sn.urgency) : '2' };
  }
  const j = b.jira || {}, pj = prev.jira || {};
  if (yes(j.enabled)) {
    const { host, why } = instanceProblem('jira', j.site);
    const token = j.token ? clean(j.token, 400) : pj.token || '';
    const project = clean(j.project, 20).toUpperCase();
    if (why) errors.push(why); else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean(j.email)) || !token) errors.push('Jira needs the email address and API token of the account that creates issues.');
    else if (!/^[A-Z][A-Z0-9_]{1,19}$/.test(project)) errors.push('Write the Jira project key, for example IT.');
    else out.jira = { enabled: true, site: host, email: clean(j.email, 200).toLowerCase(), token, project, issueType: clean(j.issueType, 40) || 'Task' };
  }
  return { settings: out, errors };
}
export const maskTickets = s => ({ events: s.events,
  servicenow: s.servicenow?.enabled ? { ...s.servicenow, password: '', hasPassword: !!s.servicenow.password } : { enabled: false },
  jira: s.jira?.enabled ? { ...s.jira, token: '', hasToken: !!s.jira.token } : { enabled: false } });

const basic = (u, p) => 'Basic ' + Buffer.from(`${u}:${p}`).toString('base64');
const describe = msg => [msg.text, ...(msg.facts || []).map(([k, v]) => `${k}: ${v}`), msg.link ? `Open NexpatchOnline: ${msg.link}` : ''].filter(Boolean).join('\n');

export function serviceNowRequest(sn, msg, org) {
  return { url: `https://${sn.instance}/api/now/table/incident`, init: { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: basic(sn.user, sn.password) },
    body: JSON.stringify({ short_description: `[NexpatchOnline] ${msg.title}`.slice(0, 160), description: `${org}\n\n${describe(msg)}`, urgency: sn.urgency, impact: '2', category: 'software',
      ...(sn.assignmentGroup ? { assignment_group: sn.assignmentGroup } : {}) }) } };
}
export function jiraRequest(j, msg, org) {
  return { url: `https://${j.site}/rest/api/2/issue`, init: { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: basic(j.email, j.token) },
    body: JSON.stringify({ fields: { project: { key: j.project }, issuetype: { name: j.issueType }, summary: `[NexpatchOnline] ${msg.title}`.slice(0, 250), description: `${org}\n\n${describe(msg)}`, labels: ['nexpatchonline'] } }) } };
}
// The ticket number from each system's answer.
export const ticketRef = (kind, body) => (kind === 'servicenow' ? body?.result?.number || body?.result?.sys_id || '' : body?.key || '');
