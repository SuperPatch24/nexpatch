// The name of a customer's organization, for the Admin Center. Sources, best first:
//   1. Microsoft's public tenant directory (Graph findTenantInformationByTenantId), called from NexpatchOnline's own
//      tenant. Needs the application permission CrossTenantInformation.ReadBasic.All on the core app registration,
//      admin-consented in the NexpatchOnline tenant only (customers approve nothing new).
//   2. The company name given at registration (invitation, card payment or trial request).
//   3. The domain of the person who connected it (from their sign-in name).
export const domainOf = email => (/@([^@\s]+)$/.exec(String(email || '').trim().toLowerCase()) || [])[1] || '';
export const RETRY_MS = 24 * 3600e3;
export const tenantInfoPath = tid => `/v1.0/tenantRelationships/findTenantInformationByTenantId(tenantId='${encodeURIComponent(tid)}')`;

// Should we ask Microsoft for this organization's name now?
export const needsLookup = (t, now = Date.now()) => !t.orgName && (!t.orgNameCheckedAt || now - Date.parse(t.orgNameCheckedAt) > RETRY_MS);

// The fields to save after a lookup (ok: the Graph response, or an error).
export function lookupFields(res, err, now = Date.now()) {
  const at = new Date(now).toISOString();
  if (err || !res) return { orgNameCheckedAt: at, orgNameError: String(err?.message || err || 'No answer').slice(0, 200) };
  return { orgName: String(res.displayName || '').slice(0, 200), orgDomain: String(res.defaultDomainName || '').toLowerCase().slice(0, 200), orgNameCheckedAt: at, orgNameError: '' };
}

// What the Admin Center shows.
export function orgView(t) {
  const domain = t.orgDomain || domainOf(t.activatedBy);
  return { orgName: t.orgName || t.company || '', orgDomain: domain, orgNameSource: t.orgName ? 'microsoft' : t.company ? 'registration' : domain ? 'domain' : '' };
}
