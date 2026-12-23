import assert from 'node:assert/strict';
import test from 'node:test';
import { orderingKeyFor } from './recording-command-publisher.js';

test('#1359 a click-to-call originate and its cancel share one ordering key', () => {
  const leg = '6e9a4adf-1120-4a63-9e5b-89aecbf88b16';
  const common = {
    vendor: 'freeswitch' as const,
    telephonyNodeId: 'fs-local',
    deliveryId: 'dlv',
    providerRequestKey: 'prv',
  };
  assert.equal(
    orderingKeyFor({
      ...common,
      type: 'call.originate',
      originationUuid: leg,
      agentExtension: '1000',
      targetIdentityId: 'target',
    }),
    orderingKeyFor({ ...common, type: 'call.cancel', callUuid: leg }),
  );
});
