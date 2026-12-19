import {
  CRM_URL_VARIABLES,
  checkCrmUrlTemplate,
  lacksCrmIdentifier,
  renderCrmUrl,
  type CrmUrlRejection,
  type CrmUrlValues,
} from '@d-contact/shared/src/crm-url.js';

export { CRM_URL_VARIABLES };

/** the values the preview uses; they are made up, never a real customer */
export const SAMPLE_VALUES: Required<CrmUrlValues> = {
  phone: '+66812345678',
  interactionId: '0b9a6c1e-3f4d-4a52-9d57-6f1e2a7c8b10',
  queue: 'Sales',
  contactId: '5c1f0a42-7e3b-4f6a-8d19-2b4c9e7a1d33',
};

export type CrmUrlPreview =
  | { kind: 'empty' }
  | { kind: 'invalid'; reason: CrmUrlRejection }
  | { kind: 'ok'; url: string; origin: string; hiddenNumberOpens: boolean };

/** what an Agent's call would open, with sample values; the same check as the API */
export function previewCrmUrl(template: string): CrmUrlPreview {
  const text = template.trim();
  if (!text) return { kind: 'empty' };
  const checked = checkCrmUrlTemplate(text);
  if (!checked.ok) return { kind: 'invalid', reason: checked.reason };
  return {
    kind: 'ok',
    url: renderCrmUrl(text, SAMPLE_VALUES),
    origin: checked.origin,
    // a withheld number leaves {phone} empty: the page still opens only if another identifier is used
    hiddenNumberOpens: !lacksCrmIdentifier(checked.variables, { ...SAMPLE_VALUES, phone: '' }),
  };
}
