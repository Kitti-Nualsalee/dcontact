import assert from 'node:assert/strict';
import test from 'node:test';
import {
  outboundVoiceBody,
  outboundVoiceDraft,
  outboundVoiceServerErrors,
  parseCountryCodes,
  parseRoute,
  routePath,
  validateOutboundVoiceDraft,
  type OutboundVoiceView,
} from './model.js';

const tenantId = '2da57d31-e7fd-44c2-81bb-c364fab9abcb';
const view: OutboundVoiceView = {
  tenantId,
  tenantName: 'Demo',
  tenantSlug: 'demo',
  sipDomain: 'dcontact.local',
  enabled: false,
  callerId: null,
  allowedCountryCodes: ['66'],
  revision: 0,
  updatedBy: null,
  updatedAt: null,
  reason: null,
  history: [],
};

test('#1129 the outside-call page has its own route with only the tenant id', () => {
  const route = parseRoute(`/tenants/${tenantId}/outbound-voice`);
  assert.deepEqual(route, { name: 'outboundVoice', tenantId });
  assert.equal(routePath(route), `/tenants/${tenantId}/outbound-voice`);
  assert.deepEqual(parseRoute('/tenants/not-a-uuid/outbound-voice'), { name: 'list' });
});

test('#1129 the form checks the caller ID, countries and reason before sending', () => {
  const draft = outboundVoiceDraft(view);
  assert.deepEqual(draft, { enabled: false, callerId: '', countries: '66', reason: '' });
  assert.deepEqual(validateOutboundVoiceDraft({ ...draft, enabled: true, reason: 'trial' }), {
    callerId: 'outboundVoice.invalid.callerIdRequired',
  });
  assert.deepEqual(
    validateOutboundVoiceDraft({ ...draft, callerId: '1234', countries: '', reason: 'x' }),
    {
      callerId: 'outboundVoice.invalid.callerId',
      countries: 'outboundVoice.invalid.countries',
      reason: 'outboundVoice.invalid.reason',
    },
  );
  const ready = {
    enabled: true,
    callerId: '02-100-0011',
    countries: '+66, 65 ',
    reason: ' trial ',
  };
  assert.deepEqual(validateOutboundVoiceDraft(ready), {});
  assert.deepEqual(outboundVoiceBody(ready, 3), {
    enabled: true,
    callerId: '021000011',
    allowedCountryCodes: ['66', '65'],
    reason: 'trial',
    expectedRevision: 3,
  });
  assert.deepEqual(parseCountryCodes(' 66 ,, 1 '), ['66', '1']);
});

test('#1129 server field errors land on the form fields', () => {
  assert.deepEqual(
    outboundVoiceServerErrors({
      callerId: 'REQUIRED',
      allowedCountryCodes: 'INVALID',
      reason: 'REQUIRED',
    }),
    {
      callerId: 'outboundVoice.invalid.callerIdRequired',
      countries: 'outboundVoice.invalid.countries',
      reason: 'outboundVoice.invalid.reason',
    },
  );
  assert.deepEqual(outboundVoiceServerErrors(undefined), {});
});
