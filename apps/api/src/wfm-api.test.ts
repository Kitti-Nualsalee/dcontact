import assert from 'node:assert/strict';
import test from 'node:test';
import { WfmError, type WfmScheduling } from '@d-contact/wfm';
import type { AuthenticatedGatewayRequest } from './gateway-auth.js';
import { WfmController, wfmHttpError } from './wfm-api.js';
import { resolveWfmRta, resolveWfmScheduling } from './wfm-config.js';

test('WFM_SCHEDULING is off unless it says on, and a misspelling stops the start', () => {
  assert.equal(resolveWfmScheduling({}), false);
  assert.equal(resolveWfmScheduling({ WFM_SCHEDULING: 'off' }), false);
  assert.equal(resolveWfmScheduling({ WFM_SCHEDULING: 'on' }), true);
  assert.throws(() => resolveWfmScheduling({ WFM_SCHEDULING: 'true' }));
});

test('#1202 WFM_RTA is off by default, needs scheduling on, and refuses a misspelling', () => {
  assert.equal(resolveWfmRta({}), false);
  assert.equal(resolveWfmRta({ WFM_SCHEDULING: 'on' }), false);
  assert.equal(resolveWfmRta({ WFM_SCHEDULING: 'on', WFM_RTA: 'on' }), true);
  assert.throws(() => resolveWfmRta({ WFM_RTA: 'on' }));
  assert.throws(() => resolveWfmRta({ WFM_SCHEDULING: 'on', WFM_RTA: 'yes' }));
});

test('WFM errors map to a status with their code, field and violations', () => {
  const invalid = wfmHttpError(new WfmError('INVALID_INPUT', 'timezone'), 'c-1');
  assert.equal(invalid.getStatus(), 400);
  assert.deepEqual(invalid.getResponse(), {
    code: 'INVALID_INPUT',
    field: 'timezone',
    correlationId: 'c-1',
  });
  assert.equal(wfmHttpError(new WfmError('SCHEDULE_NOT_FOUND')).getStatus(), 404);
  const violations = [{ code: 'SHIFT_OVERLAP' as const, userId: 'u', dateLocal: '2027-01-04' }];
  const blocked = wfmHttpError(new WfmError('SCHEDULE_HAS_VIOLATIONS', undefined, violations));
  assert.equal(blocked.getStatus(), 409);
  assert.deepEqual(blocked.getResponse(), { code: 'SCHEDULE_HAS_VIOLATIONS', violations });
  // an unexpected failure never leaks its message
  const unknown = wfmHttpError(new Error('connection refused to 10.0.0.1'), 'c-2');
  assert.equal(unknown.getStatus(), 500);
  assert.deepEqual(unknown.getResponse(), { code: 'WFM_REQUEST_FAILED', correlationId: 'c-2' });
});

test('the actor is the verified identity of the request, never the body', async () => {
  const seen: unknown[] = [];
  const wfm = {
    myShifts: async (actor: unknown) => (seen.push(actor), []),
    publish: async (actor: unknown, id: string, body: unknown) => (
      seen.push([actor, id, body]),
      {}
    ),
  } as unknown as WfmScheduling;
  const controller = new WfmController(wfm, {} as never, {} as never);
  const request = {
    gatewayIdentity: { tenantId: 't-1', userId: 'u-1', roles: ['admin', 'wfm_planner'] },
  } as unknown as AuthenticatedGatewayRequest;
  await controller.myShifts(request);
  await controller.publish(request, 's-1', { expectedVersion: 2, tenantId: 't-2', userId: 'u-2' });
  // #1202 the token's realm roles travel along (a planner is a token role, not a `users.role`)
  const actor = { tenantId: 't-1', userId: 'u-1', roles: ['admin', 'wfm_planner'] };
  assert.deepEqual(seen[0], actor);
  assert.deepEqual((seen[1] as unknown[])[0], actor);
  await assert.rejects(controller.myShifts({} as AuthenticatedGatewayRequest), { status: 403 });
});
