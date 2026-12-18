/**
 * #1340 (B1, ADR-039 item 10): the URL template a tenant sets so D-Phone desktop opens its CRM for a call.
 *
 * One authority for the format: the API checks it on save and when rendering, the Console checks it as the Admin
 * types and previews it. Variables are replaced only in the path, query and fragment, never in the host, and every
 * value is URL-encoded, so a customer value can not change where the URL points.
 */

export const CRM_URL_VARIABLES = ['phone', 'interactionId', 'queue', 'contactId'] as const;
export type CrmUrlVariable = (typeof CRM_URL_VARIABLES)[number];

/** variables that tell the CRM which customer this is; a template that uses only these needs one of them */
export const CRM_URL_IDENTIFYING: readonly CrmUrlVariable[] = ['phone', 'contactId'];

export const CRM_URL_MAX_LENGTH = 1024;

export const CRM_URL_OPEN_ON = ['ANSWERED', 'RINGING'] as const;
export type CrmUrlOpenOn = (typeof CRM_URL_OPEN_ON)[number];

export type CrmUrlRejection =
  | 'TOO_LONG'
  | 'NOT_HTTPS'
  | 'NOT_URL'
  | 'HAS_CREDENTIALS'
  | 'UNKNOWN_VARIABLE'
  | 'UNBALANCED_BRACES'
  | 'VARIABLE_IN_HOST'
  | 'CONTROL_CHARACTERS';

export type CrmUrlTemplateCheck =
  | { ok: true; origin: string; variables: readonly CrmUrlVariable[] }
  | { ok: false; reason: CrmUrlRejection };

const TOKEN = /\{([^{}]*)\}/g;
const isVariable = (name: string): name is CrmUrlVariable =>
  (CRM_URL_VARIABLES as readonly string[]).includes(name);

/** an empty template is "off" and is not checked here */
export function checkCrmUrlTemplate(template: string): CrmUrlTemplateCheck {
  if (template.length > CRM_URL_MAX_LENGTH) return { ok: false, reason: 'TOO_LONG' };
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f\s]/.test(template)) return { ok: false, reason: 'CONTROL_CHARACTERS' };
  if (!/^https:\/\//i.test(template)) {
    return { ok: false, reason: /^[a-z][a-z0-9+.-]*:/i.test(template) ? 'NOT_HTTPS' : 'NOT_URL' };
  }
  const variables = new Set<CrmUrlVariable>();
  let unknown = false;
  const authorityEnd = template.slice('https://'.length).search(/[/?#]/);
  const hostLength = authorityEnd < 0 ? template.length : 'https://'.length + authorityEnd;
  let inHost = false;
  const probe = template.replace(TOKEN, (token, name: string, offset: number) => {
    if (!isVariable(name)) {
      unknown = true;
      return 'x';
    }
    variables.add(name);
    if (offset < hostLength) inHost = true;
    return 'x';
  });
  if (unknown) return { ok: false, reason: 'UNKNOWN_VARIABLE' };
  if (/[{}]/.test(probe)) return { ok: false, reason: 'UNBALANCED_BRACES' };
  if (inHost) return { ok: false, reason: 'VARIABLE_IN_HOST' };
  let url: URL;
  try {
    url = new URL(probe);
  } catch {
    return { ok: false, reason: 'NOT_URL' };
  }
  if (url.protocol !== 'https:') return { ok: false, reason: 'NOT_HTTPS' };
  if (url.username || url.password || !url.hostname) {
    return { ok: false, reason: url.hostname ? 'HAS_CREDENTIALS' : 'NOT_URL' };
  }
  return { ok: true, origin: url.origin, variables: [...variables] };
}

export type CrmUrlValues = Partial<Record<CrmUrlVariable, string | null | undefined>>;

/** every value is encoded; a missing value is an empty string. Throws on a template that does not pass the check. */
export function renderCrmUrl(template: string, values: CrmUrlValues): string {
  const checked = checkCrmUrlTemplate(template);
  if (!checked.ok) throw new Error(`invalid CRM URL template: ${checked.reason}`);
  const url = template.replace(TOKEN, (_token, name: string) => {
    const value = values[name as CrmUrlVariable] ?? '';
    // `.` and `..` (even as %2E) are dot segments: in a path they would move the URL to another path
    return value === '.' || value === '..' ? '' : encodeURIComponent(value);
  });
  // belt and braces: the encoded values can not have moved the URL to another origin
  if (new URL(url).origin !== checked.origin) throw new Error('rendered CRM URL changed origin');
  return url;
}

/** true when the template names a customer identifier and every one it uses has no value */
export function lacksCrmIdentifier(variables: readonly CrmUrlVariable[], values: CrmUrlValues) {
  const used = variables.filter((name) => CRM_URL_IDENTIFYING.includes(name));
  return used.length > 0 && used.every((name) => !values[name]);
}
