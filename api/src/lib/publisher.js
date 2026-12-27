// Publishes a Win32 app to a client's Intune, with the deployment options chosen on the website.
// Everything runs in the cloud: the package only contains a small script, and winget installs the app on each device.
import { graph, graphAll } from './graph.js';
import { updateAppName, isUpdateAppName } from './naming.js';
import { latestWingetVersion } from './winget.js';
import { buildContent } from './intunewin.js';
import { WRAPPER, DETECT, DETECT_RANGE, REQUIREMENT, REMOVE_APP, DETECT_ABSENT } from './templates.js';
import { packageWin32Fields } from './pkgcatalog.js';

const B = '/beta/deviceAppManagement/mobileApps';
const OS = { W10_1607: '1607', W10_1809: '1809', W10_1909: '1909', W10_21H2: 'Windows10_21H2', W10_22H2: 'Windows10_22H2', W11_21H2: 'Windows11_21H2', W11_22H2: 'Windows11_22H2' };
const ARCH = { x64: 'x64', x64x86: 'x64,x86', arm64: 'arm64', AllWithARM64: 'x64,x86,arm64' };
const TARGET = { group: '#microsoft.graph.groupAssignmentTarget', allDevices: '#microsoft.graph.allDevicesAssignmentTarget', allUsers: '#microsoft.graph.allLicensedUsersAssignmentTarget' };
const GUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const b64 = t => Buffer.from(t || '', 'utf8').toString('base64');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const psq = v => String(v).replace(/'/g, "''");
// Intune stores local-time schedules as the wall-clock time with a Z suffix when useLocalTime is true.
const localStamp = d => {
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:00.000Z`;
};
const fromLocalInput = v => (v ? `${v.length === 16 ? v + ':00' : v.slice(0, 19)}.000Z` : null);

async function findApps(tid, name) {
  const apps = await graphAll(tid, `${B}?$filter=${encodeURIComponent("isof('microsoft.graph.win32LobApp')")}`);
  return apps.filter(a => a.displayName === name).sort((a, b) => Date.parse(a.createdDateTime) - Date.parse(b.createdDateTime));
}

// Every Intune app that belongs to this catalog app: the normal install app and any "Update for <app> <version>" apps.
async function findFamily(tid, name) {
  const apps = await graphAll(tid, `${B}?$filter=${encodeURIComponent("isof('microsoft.graph.win32LobApp')")}`);
  return apps.filter(a => a.displayName === name || isUpdateAppName(a.displayName, name)).sort((a, b) => Date.parse(a.createdDateTime) - Date.parse(b.createdDateTime));
}

async function resolveGroup(tid, value) {
  if (GUID.test(value)) return value;
  const q = encodeURIComponent(`displayName eq '${psq(value)}'`);
  const found = (await graph(tid, `/v1.0/groups?$filter=${q}&$select=id,displayName`)).value || [];
  if (found.length === 1) return found[0].id;
  throw new Error(found.length ? `Several groups are named \u201c${value}\u201d. Use its object ID instead.` : `No group named \u201c${value}\u201d was found.`);
}

async function resolveFilter(tid, name, cache) {
  cache.list ??= (await graph(tid, '/beta/deviceManagement/assignmentFilters')).value || [];
  const f = cache.list.find(x => x.displayName.toLowerCase() === name.toLowerCase());
  if (!f) throw new Error(`No assignment filter named \u201c${name}\u201d was found.`);
  return f.id;
}

// Every ring with the moment it starts, from o.ringStart (ISO, for maintenance windows) or now.
export function ringPlan(o, now = Date.now()) {
  const base = o.ringStart && Number.isFinite(Date.parse(o.ringStart)) ? Math.max(now, Date.parse(o.ringStart)) : now;
  return (o.rings || []).filter(r => r.group).map((r, i) => {
    const at = new Date(base + (+r.defer || 0) * 864e5);
    return { index: i, label: r.name, target: 'group', group: r.group, mode: 'include', intent: o.ringIntent, startAt: at.toISOString(), start: localStamp(at),
      deadline: o.ringIntent === 'available' ? null : localStamp(new Date(at.getTime() + (+o.grace || 0) * 36e5)), filter: o.filter, filterMode: o.filterMode };
  });
}
function buildAssignments(o) {
  if (o.method === 'rings') {
    let out = ringPlan(o);
    // Safe rollout: only the first ring now; NexpatchOnline adds the next rings once the first one went well.
    if (o.gated && out.length > 1) out = out.slice(0, 1);
    if (o.exclude) out.push({ label: o.exclude, target: 'group', group: o.exclude, mode: 'exclude', intent: o.ringIntent });
    return out;
  }
  return (o.assignments || []).map(a => ({
    label: a.target === 'allDevices' ? 'All devices' : a.target === 'allUsers' ? 'All users' : (a.groupName || a.group),
    target: a.mode === 'exclude' ? 'group' : a.target, group: a.group, mode: a.mode, intent: a.intent,
    start: fromLocalInput(a.start), deadline: a.intent === 'available' ? null : fromLocalInput(a.deadline), filter: a.filter, filterMode: a.filterMode
  }));
}

// Uploads encrypted Win32 content to Intune. Large packages go up in 6 MB blocks, as Intune recommends.
export const BLOCK_SIZE = 6 * 1024 * 1024;
export const blockIds = n => Array.from({ length: n }, (_, i) => Buffer.from(String(i).padStart(6, '0')).toString('base64'));
export async function uploadContent(tid, appId, content, log, fileName = 'Install-Update.intunewin') {
  const cv = await graph(tid, `${B}/${appId}/microsoft.graph.win32LobApp/contentVersions`, { method: 'POST', body: '{}' });
  const filesUri = `${B}/${appId}/microsoft.graph.win32LobApp/contentVersions/${cv.id}/files`;
  const file = await graph(tid, filesUri, { method: 'POST', body: JSON.stringify({
    '@odata.type': '#microsoft.graph.mobileAppContentFile', name: fileName, size: content.size, sizeEncrypted: content.encrypted.length, manifest: null, isDependency: false }) });
  const fileUri = `${filesUri}/${file.id}`;
  const waitFor = async stage => {
    for (let i = 0; i < 90; i++) {
      const f = await graph(tid, fileUri);
      if (f.uploadState === `${stage}Success`) return f;
      if (/Failed|TimedOut/.test(f.uploadState)) throw new Error(`Intune reported ${f.uploadState}.`);
      await sleep(3000);
    }
    throw new Error(`Intune took too long (${stage}).`);
  };
  const ready = await waitFor('azureStorageUriRequest');
  const total = content.encrypted.length, n = Math.max(1, Math.ceil(total / BLOCK_SIZE)), ids = blockIds(n);
  await log(n > 1 ? `Uploading the package (${Math.round(total / 1048576)} MB in ${n} parts)` : 'Uploading the package');
  for (let i = 0; i < n; i++) {
    const part = content.encrypted.subarray(i * BLOCK_SIZE, Math.min(total, (i + 1) * BLOCK_SIZE));
    let res;
    for (let attempt = 0; attempt < 3; attempt++) {
      res = await fetch(`${ready.azureStorageUri}&comp=block&blockid=${encodeURIComponent(ids[i])}`, { method: 'PUT', headers: { 'x-ms-blob-type': 'BlockBlob' }, body: part }).catch(() => null);
      if (res?.ok) break;
      await sleep(2000 * (attempt + 1));
    }
    if (!res?.ok) throw new Error(`Uploading part ${i + 1} of ${n} failed (${res?.status || 'network'}).`);
  }
  const res = await fetch(`${ready.azureStorageUri}&comp=blocklist`, { method: 'PUT', headers: { 'Content-Type': 'application/xml' },
    body: `<?xml version="1.0" encoding="utf-8"?><BlockList>${ids.map(id => `<Latest>${id}</Latest>`).join('')}</BlockList>` });
  if (!res.ok) throw new Error(`Finishing the upload failed (${res.status}).`);
  await graph(tid, `${fileUri}/commit`, { method: 'POST', body: JSON.stringify({ fileEncryptionInfo: content.encryptionInfo }) });
  await log('Waiting for Intune to process the package');
  await waitFor('commitFile');
  await graph(tid, `${B}/${appId}`, { method: 'PATCH', body: JSON.stringify({ '@odata.type': '#microsoft.graph.win32LobApp', committedContentVersion: cv.id }) });
}

export async function publishStoreApp(tid, app, o, log) {
  const productId = String(app.storeProductId || '').trim().toUpperCase();
  if (!/^[A-Z0-9]{8,16}$/.test(productId)) throw new Error('A verified Microsoft Store product ID is required.');
  const appStoreUrl = String(app.appStoreUrl || `https://apps.microsoft.com/detail/${productId}`);
  const u = new URL(appStoreUrl);
  if (u.protocol !== 'https:' || !['apps.microsoft.com', 'www.microsoft.com', 'microsoft.com'].includes(u.hostname)) throw new Error('The app Store URL is not a trusted Microsoft Store URL.');
  await log('Preparing native Microsoft Store app in Intune');
  const all = await graphAll(tid, B);
  let target = all.find(x => x['@odata.type'] === '#microsoft.graph.windowsStoreApp' && String(x.appStoreUrl || '').toLowerCase() === appStoreUrl.toLowerCase());
  if (!target) {
    target = await graph(tid, B, { method: 'POST', body: JSON.stringify({
      '@odata.type': '#microsoft.graph.windowsStoreApp',
      displayName: app.name,
      description: `${app.name} from the Microsoft Store. Managed by NexpatchOnline.`,
      publisher: app.vendor || 'Publisher not verified',
      appStoreUrl,
      informationUrl: o.infoUrl || appStoreUrl,
      notes: o.notes || 'Microsoft Store app; update delivery is managed by Microsoft Store / Intune.',
      isFeatured: !!o.featured
    }) });
    await log('Created Microsoft Store app in Intune; waiting for Store processing');
  }
  if (target.publishingState !== 'published') {
    for (let i = 0; i < 60; i++) {
      const current = await graph(tid, `${B}/${target.id}`);
      if (current.publishingState === 'published') { target = current; break; }
      await sleep(5000);
    }
    if (target.publishingState !== 'published') {
      const current = await graph(tid, `${B}/${target.id}`);
      if (current.publishingState !== 'published') throw new Error('Intune is still processing this Microsoft Store app or could not publish it. Check its status in Intune before retrying.');
      target = current;
    }
  } else {
    await log('This Microsoft Store app already exists in Intune; checking assignments');
  }

  const assignments = buildAssignments(o);
  const current = ((await graph(tid, `${B}/${target.id}/assignments`)).value || []).map(a => `${a.target['@odata.type']}|${a.target.groupId || ''}|${a.intent}`);
  let added = 0;
  for (const a of assignments) {
    const groupId = a.target === 'group' ? await resolveGroup(tid, a.group) : null;
    const type = a.mode === 'exclude' ? '#microsoft.graph.exclusionGroupAssignmentTarget' : TARGET[a.target];
    if (!type) throw new Error(`Unsupported assignment target: ${a.target}`);
    if (current.includes(`${type}|${groupId || ''}|${a.intent}`)) { await log(`${a.label}: already assigned`); continue; }
    const assignment = {
      '@odata.type': '#microsoft.graph.mobileAppAssignment',
      intent: a.intent,
      source: 'direct',
      target: { '@odata.type': type, ...(groupId ? { groupId } : {}), deviceAndAppManagementAssignmentFilterId: null, deviceAndAppManagementAssignmentFilterType: 'none' },
      settings: null
    };
    await graph(tid, `${B}/${target.id}/assignments`, { method: 'POST', body: JSON.stringify(assignment) });
    added++;
    await log(`${a.intent} assignment added: ${a.label}`);
  }
  return { appId: target.id, version: 'Microsoft Store managed', assignmentsAdded: added };
}

export async function publishApp(tid, app, o, log) {
  const assignments = buildAssignments(o);
  const includes = assignments.filter(a => a.mode !== 'exclude');
  const uninstallOnly = includes.length > 0 && includes.every(a => a.intent === 'uninstall');
  const existing = await findFamily(tid, app.name);
  let target, version, superseded = false;

  if (uninstallOnly) {
    target = existing.filter(a => a.displayName === app.name).at(-1) || existing.at(-1);
    if (!target) throw new Error(`${app.name} isn\u2019t in Intune, so there\u2019s nothing to uninstall.`);
    if (/exit 0/.test(target.uninstallCommandLine || '')) throw new Error(`${app.name} was published by an older NexpatchOnline version without an uninstall command. Publish it again first.`);
    version = target.displayVersion;
    await log(`Using ${app.name} ${version}, already in Intune`);
  } else {
    const pkg = app.source === 'package' ? app.pkg : null;
    const rb = o.rollback && o.rollback.to && o.rollback.from ? o.rollback : null;
    if (rb && pkg) throw new Error('Packaged apps can’t be rolled back to an older version this way. Their new version was stopped instead.');
    if (rb) { version = String(rb.to); o.pinVersion = version; await log(`Rolling back ${app.name} from ${rb.from} to ${version}`); }
    else if (pkg) { version = pkg.version; await log(`Using the NexpatchOnline package for ${app.name} ${version}`); }
    else { await log('Checking winget for the latest version'); version = await latestWingetVersion(app.winget); }
    const same = rb ? null : existing.find(a => a.displayVersion === version && (o.updateOnly ? isUpdateAppName(a.displayName, app.name) : a.displayName === app.name));
    if (same) {
      target = same;
      await log(`${app.name} ${version} is already in Intune, so only the assignments are added`);
    } else {
      await log(`Building ${app.name} ${version}`);
      const procs = (o.procs || []).filter(Boolean).map(p => `'${psq(p)}'`).join(',');
      const wrapper = WRAPPER.replace('__ID__', app.winget).replace('__NAME__', psq(app.name)).replace('__PROCS__', procs)
        .replace('__CONFLICT__', o.conflict || 'Close').replace('__MINUTES__', String(+o.confMin || 10))
        .replace('__PINVERSION__', psq(o.pinVersion || '')).replace('__PRE64__', b64(o.pre)).replace('__POST64__', b64(o.post)).replaceAll('__ACTION__', o.updateOnly ? 'upgrade' : 'install');
      let content;
      if (pkg) { await log('Fetching the installer files'); content = buildContent(await app.loadFiles()); }
      else content = buildContent({ 'Install-Update.ps1': '\ufeff' + wrapper });

      let detection;
      if (o.detect === 'file' && o.detectFile) {
        const i = o.detectFile.lastIndexOf('\\');
        detection = { '@odata.type': '#microsoft.graph.win32LobAppFileSystemDetection', operator: 'greaterThanOrEqual', detectionValue: version,
          path: o.detectFile.slice(0, i), fileOrFolderName: o.detectFile.slice(i + 1), check32BitOn64System: false, detectionType: 'version' };
      } else {
        const script = rb ? DETECT_RANGE.replace('__NAME__', app.reg).replace('__VER__', version).replace('__MAX__', String(rb.from))
          : o.detect === 'script' && o.detectScript ? o.detectScript : DETECT.replace('__NAME__', app.reg).replace('__VER__', version);
        detection = { '@odata.type': '#microsoft.graph.win32LobAppPowerShellScriptDetection', enforceSignatureCheck: false, runAs32Bit: false, scriptContent: b64(script) };
      }
      const requirementRules = [];
      const scriptReq = (name, script, value) => ({ '@odata.type': '#microsoft.graph.win32LobAppPowerShellScriptRequirement', operator: 'equal', detectionValue: value,
        displayName: name, enforceSignatureCheck: false, runAs32Bit: false, runAsAccount: 'system', scriptContent: b64(script), detectionType: 'string' });
      if (o.updateOnly) requirementRules.push(scriptReq('Requirement.ps1', REQUIREMENT.replace('__NAME__', app.reg), 'Installed'));
      if (o.regKey) requirementRules.push({ '@odata.type': '#microsoft.graph.win32LobAppRegistryRequirement', operator: 'notConfigured', detectionValue: null,
        check32BitOn64System: false, keyPath: o.regKey, valueName: o.regValue || null, detectionType: o.regType || 'exists' });
      if (o.reqScript) requirementRules.push(scriptReq('Requirement-Custom.ps1', o.reqScript, 'Applicable'));

      const body = {
        '@odata.type': '#microsoft.graph.win32LobApp',
        displayName: o.updateOnly ? updateAppName(app.name, version) : app.name,
        description: rb ? `${app.name} ${version}, rolled back from ${rb.from} by NexpatchOnline from winget (${app.winget}).`
          : o.updateOnly ? `Update for ${app.name} to ${version}. Installs only on devices that already have ${app.name}. Packaged by NexpatchOnline from winget (${app.winget}).` : `${app.name} ${version}, packaged by NexpatchOnline from winget (${app.winget}).`, publisher: app.vendor || app.name,
        displayVersion: version, developer: '', owner: '', notes: o.notes || '', informationUrl: o.infoUrl || '', privacyInformationUrl: '', isFeatured: !!o.featured,
        fileName: 'Install-Update.intunewin', setupFilePath: 'Install-Update.ps1',
        installCommandLine: 'powershell.exe -ExecutionPolicy Bypass -NoProfile -File .\\Install-Update.ps1',
        uninstallCommandLine: 'powershell.exe -ExecutionPolicy Bypass -NoProfile -File .\\Install-Update.ps1 -Uninstall',
        installExperience: { runAsAccount: 'system', deviceRestartBehavior: o.restart || 'suppress', maxRunTimeInMinutes: +o.maxTime || 60 },
        minimumSupportedWindowsRelease: OS[o.minOS] || '1809', msiInformation: null, runAs32bit: false,
        allowedArchitectures: ARCH[o.arch] || 'x64', applicableArchitectures: 'none',
        detectionRules: [detection],
        returnCodes: [{ returnCode: 0, type: 'success' }, { returnCode: 1707, type: 'success' }, { returnCode: 3010, type: 'softReboot' }, { returnCode: 1641, type: 'hardReboot' }, { returnCode: 1618, type: 'retry' }]
      };
      if (+o.disk > 0) body.minimumFreeDiskSpaceInMB = +o.disk;
      if (+o.mem > 0) body.minimumMemoryInMB = +o.mem;
      if (+o.cpus > 0) body.minimumNumberOfProcessors = +o.cpus;
      if (+o.cpuMhz > 0) body.minimumCpuSpeedInMHz = +o.cpuMhz;
      if (requirementRules.length) body.requirementRules = requirementRules;
      if (o.allowUninst) body.allowAvailableUninstall = true;
      if (pkg) {
        // A packaged installer: its own commands and detection, chosen and checked in the Admin Center packager.
        Object.assign(body, packageWin32Fields(pkg, { detectScript: (name, ver) => DETECT.replace('__NAME__', name).replace('__VER__', ver) }));
        body.description = o.updateOnly ? `Update for ${app.name} to ${version}. Installs only on devices that already have ${app.name}. Packaged by NexpatchOnline.` : `${app.name} ${version}, packaged by NexpatchOnline.`;
        body.installExperience = { ...body.installExperience, deviceRestartBehavior: o.restart || pkg.restart, maxRunTimeInMinutes: +o.maxTime || pkg.maxRunTime };
        if (!o.arch) body.allowedArchitectures = ARCH[pkg.arch] || 'x64';
        if (o.detect === 'file' || o.detect === 'script') body.detectionRules = [detection];
      }

      await log('Creating the app in Intune');
      target = await graph(tid, B, { method: 'POST', body: JSON.stringify(body) });
      try {
        await uploadContent(tid, target.id, content, log, pkg ? 'NexpatchOnlinePackage.intunewin' : 'Install-Update.intunewin');
      } catch (err) {
        await graph(tid, `${B}/${target.id}`, { method: 'DELETE' }).catch(() => {});
        throw err;
      }

      // Dependencies and supersedence are saved together
      const relationships = [];
      for (const name of o.deps || []) {
        const dep = (await findApps(tid, name)).at(-1);
        if (dep) relationships.push({ '@odata.type': '#microsoft.graph.mobileAppDependency', dependencyType: o.depType === 'Detect' ? 'detect' : 'autoInstall', targetId: dep.id });
        else await log(`Dependency \u201c${name}\u201d isn\u2019t in Intune yet, skipped`);
      }
      const old = [];
      if (rb) { const bad = existing.find(x => x.id === rb.fromAppId) || existing.filter(x => x.displayName === app.name && x.displayVersion === rb.from).at(-1); if (bad) old.push(bad); o.superType = 'Replace'; }
      else if (o.supersede && existing.length) old.push(existing.at(-1));
      for (const name of o.superOther || []) { const x = (await findApps(tid, name)).at(-1); if (x) old.push(x); else await log(`\u201c${name}\u201d isn\u2019t in Intune, so it can\u2019t be superseded`); }
      for (const x of old) relationships.push({ '@odata.type': '#microsoft.graph.mobileAppSupersedence', supersedenceType: (o.superType || 'Update').toLowerCase(), targetId: x.id });
      if (relationships.length) {
        await graph(tid, `${B}/${target.id}/updateRelationships`, { method: 'POST', body: JSON.stringify({ relationships }) });
        superseded = old.length > 0;
        if (old.length) await log(`Supersedes ${old.map(x => `${x.displayName} ${x.displayVersion}`).join(', ')}`);
        if (relationships.length > old.length) await log(`Dependencies: ${(o.deps || []).join(', ')}`);
      }
    }
  }

  const added = await assignToApp(tid, target.id, assignments, o, log, { superseded });
  return { appId: target.id, version, assignmentsAdded: added, intuneName: target.displayName, rings: o.method === 'rings' ? ringPlan(o) : null };
}

// Adds assignments to an app already in Intune (also used to add the next ring of a safe rollout).
export async function assignToApp(tid, appId, assignments, o, log, { superseded = false } = {}) {
  const target = { id: appId };
  const current = ((await graph(tid, `${B}/${target.id}/assignments`)).value || []).map(a => `${a.target['@odata.type']}|${a.target.groupId || ''}|${a.intent}`);
  const filters = {};
  let added = 0;
  for (const a of assignments) {
    try {
      const groupId = a.target === 'group' ? await resolveGroup(tid, a.group) : null;
      const type = a.mode === 'exclude' ? '#microsoft.graph.exclusionGroupAssignmentTarget' : TARGET[a.target];
      if (current.includes(`${type}|${groupId || ''}|${a.intent}`)) { await log(`${a.label}: already assigned`); continue; }
      const t = { '@odata.type': type, groupId: groupId || undefined, deviceAndAppManagementAssignmentFilterId: null, deviceAndAppManagementAssignmentFilterType: 'none' };
      if (a.mode !== 'exclude' && a.filter) { t.deviceAndAppManagementAssignmentFilterId = await resolveFilter(tid, a.filter, filters); t.deviceAndAppManagementAssignmentFilterType = (a.filterMode || 'Include').toLowerCase(); }
      const body = { '@odata.type': '#microsoft.graph.mobileAppAssignment', intent: a.intent, source: 'direct', target: t, settings: null };
      if (a.mode !== 'exclude') {
        body.settings = { '@odata.type': '#microsoft.graph.win32LobAppAssignmentSettings', notifications: o.notify || 'showAll', deliveryOptimizationPriority: o.dop || 'notConfigured', restartSettings: null, installTimeSettings: null };
        // Intune rejects device-local time and deadlines on Available assignments: send only the start, in UTC
        if (a.intent === 'available') { if (a.start) body.settings.installTimeSettings = { startDateTime: a.start }; }
        else if (a.start || a.deadline) body.settings.installTimeSettings = { useLocalTime: true, startDateTime: a.start || null, deadlineDateTime: a.deadline || null };
        // Intune only accepts restart settings when the app's restart behavior is 'based on return codes'
        if (a.intent !== 'available' && o.graceOn && o.restart === 'basedOnReturnCode') body.settings.restartSettings = { gracePeriodInMinutes: +o.graceMin || 1440, countdownDisplayBeforeRestartInMinutes: +o.countdown || 15, restartNotificationSnoozeDurationInMinutes: +o.snooze > 0 ? +o.snooze : null };
        if (a.intent === 'available' && o.autoUpd && superseded) body.settings.autoUpdateSettings = { autoUpdateSupersededAppsState: 'enabled' };
      }
      try {
        await graph(tid, `${B}/${target.id}/assignments`, { method: 'POST', body: JSON.stringify(body) });
      } catch (err) {
        if (!/\(400\)/.test(err.message)) throw err;
        // A freshly uploaded app can still be finishing in Intune; try once more shortly
        await sleep(15000);
        await graph(tid, `${B}/${target.id}/assignments`, { method: 'POST', body: JSON.stringify(body) });
      }
      added++;
      await log(`${a.mode === 'exclude' ? 'Excluded' : a.intent[0].toUpperCase() + a.intent.slice(1)}: ${a.label}${a.start ? ', from ' + a.start.slice(0, 16).replace('T', ' ') : a.mode === 'exclude' ? '' : ', as soon as possible'}${a.deadline ? ', deadline ' + a.deadline.slice(0, 16).replace('T', ' ') : ''}`);
    } catch (err) {
      await log(`Skipped ${a.label}: ${err.message}`);
    }
  }
  return added;

}

// Remove unwanted software: a Win32 app "Remove <name>" whose install uninstalls every matching app and whose
// detection is "it's gone". Assigned like any other app (rings with safe rollouts, groups, all devices).
export const removalAppName = label => `Remove ${label}`;
export const removalPattern = (name, match) => (match === 'startsWith' ? `${String(name).replace(/[\[\]*?`]/g, '')}*` : String(name).replace(/[\[\]*?`]/g, ''));
export async function publishRemoval(tid, spec, o, log) {
  const pattern = removalPattern(spec.name, spec.match);
  const label = spec.label || spec.name;
  const switches = String(spec.switches || '').replace(/['`$;&|<>]/g, '').slice(0, 200);
  const version = new Date().toISOString().slice(0, 10).replace(/-/g, '.');
  await log(`Building a removal package for “${pattern}”`);
  const script = REMOVE_APP.replace('__PATTERN__', psq(pattern)).replace('__SWITCHES__', psq(switches));
  const content = buildContent({ 'Remove-App.ps1': '\ufeff' + script });
  const body = {
    '@odata.type': '#microsoft.graph.win32LobApp', displayName: removalAppName(label), displayVersion: version,
    description: `Removes ${label} (every installed app matching “${pattern}”). Created by NexpatchOnline. Devices where it is already gone are reported as done.`,
    publisher: 'NexpatchOnline', developer: '', owner: '', notes: spec.reason ? `Reason: ${String(spec.reason).slice(0, 300)}` : '', informationUrl: '', privacyInformationUrl: '', isFeatured: false,
    fileName: 'Remove-App.intunewin', setupFilePath: 'Remove-App.ps1',
    installCommandLine: 'powershell.exe -ExecutionPolicy Bypass -NoProfile -File .\\Remove-App.ps1',
    uninstallCommandLine: 'cmd.exe /c exit 0',
    installExperience: { runAsAccount: 'system', deviceRestartBehavior: 'suppress', maxRunTimeInMinutes: 60 },
    minimumSupportedWindowsRelease: '1809', msiInformation: null, runAs32bit: false, allowedArchitectures: 'x64,x86,arm64', applicableArchitectures: 'none',
    detectionRules: [{ '@odata.type': '#microsoft.graph.win32LobAppPowerShellScriptDetection', enforceSignatureCheck: false, runAs32Bit: false, scriptContent: b64(DETECT_ABSENT.replace('__PATTERN__', psq(pattern))) }],
    returnCodes: [{ returnCode: 0, type: 'success' }, { returnCode: 3010, type: 'softReboot' }, { returnCode: 1641, type: 'hardReboot' }, { returnCode: 1618, type: 'retry' }]
  };
  await log('Creating the removal app in Intune');
  const target = await graph(tid, B, { method: 'POST', body: JSON.stringify(body) });
  try { await uploadContent(tid, target.id, content, log, 'Remove-App.intunewin'); }
  catch (err) { await graph(tid, `${B}/${target.id}`, { method: 'DELETE' }).catch(() => {}); throw err; }
  const added = await assignToApp(tid, target.id, buildAssignments(o), o, log);
  return { appId: target.id, version, assignmentsAdded: added, intuneName: target.displayName, rings: o.method === 'rings' ? ringPlan(o) : null };
}
