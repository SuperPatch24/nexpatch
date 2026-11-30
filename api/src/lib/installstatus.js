// Intune's per-device install status for one app, with the error codes explained in plain words.
// Intune's report endpoints answer { Schema: [{ Column }], Values: [[...]] }; rows are arrays in Schema order.

export const REPORT_SELECT = ['DeviceName', 'UserPrincipalName', 'Platform', 'AppVersion', 'InstallState', 'InstallStateDetail',
  'LastModifiedDateTime', 'DeviceId', 'ErrorCode', 'HexErrorCode', 'ApplicationId', 'AppInstallState', 'AppInstallStateDetails'];

export function reportRows(res) {
  const cols = (res?.Schema || res?.schema || []).map(c => c.Column || c.column || c.name);
  return (res?.Values || res?.values || []).map(v => Array.isArray(v) ? Object.fromEntries(cols.map((c, i) => [c, v[i]])) : v);
}

export const hex = n => {
  if (n === null || n === undefined || n === '') return '';
  if (typeof n === 'string' && /^0x/i.test(n)) return '0x' + n.slice(2).toUpperCase().padStart(8, '0');
  const v = Number(n); if (!Number.isFinite(v)) return '';
  return '0x' + (v >>> 0).toString(16).toUpperCase().padStart(8, '0');
};

const BLOCKED = 'Windows blocked the agent installer. App Control (or AppLocker) is stopping it. On App Control → Base policy, use Allow the agent, wait for the device to check in with Intune, then sync it so Intune tries again.';
const LOG = 'The agent’s log on the device says why: C:\\ProgramData\\NexpatchOnline\\Agent\\logs (any signed-in user can open it).';
// Error codes Intune reports for a Win32 app, as hex. Only codes whose meaning is documented by Windows or Intune.
export const ERRORS = {
  '0x800711C7': BLOCKED,   // ERROR_SYSTEM_INTEGRITY_POLICY_VIOLATION: App Control (code integrity) blocked the file
  '0x800704EC': BLOCKED,   // ERROR_ACCESS_DISABLED_BY_POLICY: AppLocker / software restriction policy
  '0x80070241': BLOCKED,   // ERROR_INVALID_IMAGE_HASH: the file failed a code integrity check
  '0x87D1041C': 'The installer finished, but Intune didn’t find the agent afterwards (it looks for the Version value under HKLM\\SOFTWARE\\NexpatchOnline\\Agent). ' + LOG,
  '0x80070005': 'Access denied while installing. Something on the device (often security software) stopped the agent from writing to Program Files or its data folder. ' + LOG,
  '0x87D30067': 'The device couldn’t download the package from Intune. It retries on its own; check the device’s internet access.',
  '0x80070643': 'The installer reported a fatal error. ' + LOG
};

// One row of the report -> { device, user, version, status, code, advice, updated }.
export function explainRow(r) {
  const state = String(r.InstallState ?? r.AppInstallState ?? '').toLowerCase();
  const detail = String(r.InstallStateDetail ?? r.AppInstallStateDetails ?? '');
  const raw = r.HexErrorCode || r.ErrorCode;
  let code = hex(raw); if (code === '0x00000000') code = '';
  const status = /^(installed|1)$/.test(state) ? 'installed' : /^(failed|2|5)$/.test(state) || code ? 'failed' : /notapplicable|not applicable|^4$/.test(state) ? 'notApplicable' : 'pending';
  let advice = '';
  if (status === 'failed') {
    const n = Number(r.ErrorCode);
    advice = ERRORS[code] || (Number.isFinite(n) && n > 0 && n < 0x10000
      ? `The agent installer stopped with exit code ${n}. ${LOG}`
      : `Intune reports ${code || 'an error'}${detail ? ` (${detail})` : ''}. Open the device in Intune for details, or check the agent log. ${LOG}`);
  }
  return { device: r.DeviceName || '', user: r.UserPrincipalName || '', version: r.AppVersion || '', status, state: r.InstallState ?? '', detail, code, advice, updated: r.LastModifiedDateTime || '' };
}
