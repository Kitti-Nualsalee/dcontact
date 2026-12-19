import assert from 'node:assert/strict';
import { test } from 'node:test';
import { crmTarget } from './use-crm-pop';

const mine = (state: string) => ({ id: 'call-1', state });

test('#1340: the call of the work session this app holds is asked for by its state', () => {
  assert.deepEqual(
    crmTarget({ interaction: mine('ASSIGNED'), call: 'RINGING', deviceEnabled: true }),
    {
      source: 'lease',
      interactionId: 'call-1',
      moment: 'RINGING',
    },
  );
  assert.deepEqual(
    crmTarget({ interaction: mine('ACTIVE'), call: 'ACTIVE', deviceEnabled: false }),
    {
      source: 'lease',
      interactionId: 'call-1',
      moment: 'ANSWERED',
    },
  );
  // a call waiting for its wrap-up opens nothing
  assert.equal(
    crmTarget({ interaction: mine('WRAPUP'), call: 'IDLE', deviceEnabled: true }),
    undefined,
  );
});

test('#1340: with no work session of this app (Workspace holds it) the device call is asked for', () => {
  assert.deepEqual(crmTarget({ interaction: null, call: 'RINGING', deviceEnabled: true }), {
    source: 'device',
    moment: 'RINGING',
  });
  assert.deepEqual(crmTarget({ interaction: undefined, call: 'ACTIVE', deviceEnabled: true }), {
    source: 'device',
    moment: 'ANSWERED',
  });
});

test('#1340: nothing is asked while idle or when this phone is not the Agent device for customer work', () => {
  assert.equal(crmTarget({ interaction: null, call: 'IDLE', deviceEnabled: true }), undefined);
  assert.equal(crmTarget({ interaction: null, call: 'RINGING', deviceEnabled: false }), undefined);
});
