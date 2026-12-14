import assert from 'node:assert/strict';
import test from 'node:test';
import {
  J2_ERROR_CONTRACT,
  J2_COMMAND_EVENT_TYPE,
  J2_EVENT_TYPES,
  J2_RESULT_EVENT_TYPE,
  J2PayloadContractError,
  actionKey,
  assertInteractionOutcomeEnvelope,
  assertOwnerCommandCausation,
  assertOwnerCommandEnvelope,
  assertOwnerRequestHash,
  assertOwnerResultBinding,
  assertOwnerResultEnvelope,
  assertOwnerResultQueryBinding,
  campaignId,
  canonicalInteractionOutcomeHash,
  assertOwnerActionQueryEnvelope,
  canonicalOwnerRequestHash,
  createOwnerActionQueryEnvelope,
  createOwnerResultEnvelope,
  processOwnerCommandEvent,
  commandId,
  contactId,
  enrollmentId,
  interactionId,
  journeyId,
  outcomeId,
  teamId,
  tenantId,
  validateInteractionOutcomePayload,
  validateOwnerActionQuery,
  validateOwnerCommandPayload,
  validateOwnerResultPayload,
  withOwnerRequestHash,
  type InteractionOutcomePayloadV1,
  type J2KafkaEnvelopeV2,
  type J2OwnerCommandDraftV1,
  type J2OwnerResultPayloadV1,
} from './index.js';

const tenant = tenantId('tenant-a');

const outcome: InteractionOutcomePayloadV1 = {
  contractVersion: 1,
  outcomeType: 'INTERACTION_DISPOSITION_RECORDED',
  outcomeId: outcomeId('outcome-a'),
  outcomeVersion: 2,
  interactionId: interactionId('interaction-a'),
  contactId: contactId('contact-a'),
  outcomeCode: 'CALLBACK_REQUESTED',
  effectiveAt: '2026-09-11T10:00:00.000Z',
  supersedesVersion: 1,
};

const commandDraft: J2OwnerCommandDraftV1 = {
  contractVersion: 1,
  commandId: commandId('command-a'),
  actionKey: actionKey('enrollment-a:1:campaign-a'),
  journeyId: journeyId('journey-a'),
  journeyVersion: 1,
  enrollmentId: enrollmentId('enrollment-a'),
  stepId: 'campaign-a',
  sourceOutcome: {
    outcomeType: outcome.outcomeType,
    outcomeId: outcome.outcomeId,
    outcomeVersion: outcome.outcomeVersion,
  },
  interactionId: outcome.interactionId,
  contactId: outcome.contactId!,
  sourceOwnerTeamId: teamId('team-source'),
  targetOwnerTeamId: teamId('team-target'),
  commandType: 'ADMIT_CAMPAIGN_TARGET',
  intent: { campaignId: campaignId('campaign-a') },
};

test('a disposition outcome may name the tenant disposition behind its kind without changing the kind hash', () => {
  const withCode = { ...outcome, dispositionCode: 'BILLING_QUESTION' };
  assert.deepEqual(validateInteractionOutcomePayload(withCode), withCode);
  assert.equal(validateInteractionOutcomePayload(outcome).outcomeCode, withCode.outcomeCode);
  assert.notEqual(
    canonicalInteractionOutcomeHash(withCode),
    canonicalInteractionOutcomeHash(outcome),
  );
  assert.throws(
    () => validateInteractionOutcomePayload({ ...outcome, dispositionCode: 'lower case' }),
    (error: unknown) =>
      error instanceof J2PayloadContractError && error.code === 'PAYLOAD_VALIDATION_FAILED',
  );
  assert.throws(() =>
    validateInteractionOutcomePayload({
      ...outcome,
      outcomeType: 'INTERACTION_ABANDONED',
      outcomeCode: 'ABANDONED',
      dispositionCode: 'BILLING_QUESTION',
    }),
  );
});

test('validates the closed outcome allowlist and canonical correction lineage', () => {
  assert.deepEqual(validateInteractionOutcomePayload(outcome), outcome);
  assert.throws(
    () => validateInteractionOutcomePayload({ ...outcome, contractVersion: 2 }),
    (error: unknown) =>
      error instanceof J2PayloadContractError && error.code === 'UNSUPPORTED_CONTRACT_VERSION',
  );
  assert.throws(
    () => validateInteractionOutcomePayload({ ...outcome, transcript: 'customer text' }),
    (error: unknown) =>
      error instanceof J2PayloadContractError && error.code === 'PAYLOAD_VALIDATION_FAILED',
  );
  assert.throws(() =>
    validateInteractionOutcomePayload({
      ...outcome,
      outcomeType: 'INTERACTION_ABANDONED',
      outcomeCode: 'CALLBACK_REQUESTED',
    }),
  );
  assert.throws(() =>
    validateInteractionOutcomePayload({ ...outcome, outcomeCode: 'UNREVIEWED_CODE' }),
  );
});

test('hashes normalized semantic outcome fields deterministically', () => {
  const reordered = {
    effectiveAt: outcome.effectiveAt,
    outcomeCode: outcome.outcomeCode,
    interactionId: outcome.interactionId,
    outcomeVersion: outcome.outcomeVersion,
    contactId: outcome.contactId,
    outcomeId: outcome.outcomeId,
    supersedesVersion: outcome.supersedesVersion,
    outcomeType: outcome.outcomeType,
    contractVersion: outcome.contractVersion,
  };
  assert.equal(
    canonicalInteractionOutcomeHash(reordered),
    canonicalInteractionOutcomeHash(outcome),
  );
  assert.notEqual(
    canonicalInteractionOutcomeHash({ ...outcome, effectiveAt: '2026-09-11T10:01:00.000Z' }),
    canonicalInteractionOutcomeHash(outcome),
  );
});

test('binds owner request hash to tenant, action, target and normalized intent', () => {
  const command = withOwnerRequestHash(tenant, commandDraft);
  assert.deepEqual(assertOwnerRequestHash(tenant, command), command);
  assert.equal(command.requestHash, canonicalOwnerRequestHash(tenant, commandDraft));
  assert.equal(
    command.requestHash,
    canonicalOwnerRequestHash(tenant, { ...commandDraft, commandId: commandId('command-retry') }),
  );
  assert.throws(() => assertOwnerRequestHash(tenantId('tenant-b'), command));
  assert.throws(() =>
    assertOwnerRequestHash(tenant, {
      ...command,
      intent: { campaignId: campaignId('campaign-b') },
    }),
  );
});

test('rejects free-form, PII-shaped and mismatched transition command fields', () => {
  const command = withOwnerRequestHash(tenant, commandDraft);
  assert.throws(() => validateOwnerCommandPayload({ ...command, note: 'free text' }));
  assert.throws(() =>
    validateOwnerCommandPayload({
      ...command,
      contactId: 'customer@example.com',
    }),
  );
  assert.throws(() =>
    validateOwnerCommandPayload({
      ...command,
      contactId: '081-234-5678',
    }),
  );

  const cancelDraft: J2OwnerCommandDraftV1 = {
    ...commandDraft,
    commandId: commandId('command-cancel'),
    commandType: 'CANCEL_CAMPAIGN_TARGET',
    intent: {
      originalActionKey: actionKey('another-action'),
      reasonCode: 'OUTCOME_CORRECTED',
    },
  };
  assert.throws(() => validateOwnerCommandPayload(withOwnerRequestHash(tenant, cancelDraft)));
});

test('validates command-specific owner result status and failure semantics', () => {
  const command = withOwnerRequestHash(tenant, commandDraft);
  const result: J2OwnerResultPayloadV1 = {
    contractVersion: 1,
    commandId: command.commandId,
    actionKey: command.actionKey,
    requestHash: command.requestHash,
    commandType: command.commandType,
    status: 'ADMITTED',
    code: 'ADMITTED',
    category: 'BUSINESS',
    reasonCode: 'CAMPAIGN_TARGET_ADMITTED',
    failureClass: 'NONE',
    retryDisposition: 'NONE',
    observedAt: '2026-09-11T10:00:01.000Z',
    ownerAggregate: { type: 'campaign_target', id: 'record-a', version: 1 },
    auditRef: 'audit-a',
  };
  assert.deepEqual(validateOwnerResultPayload(result), result);
  assert.throws(() => validateOwnerResultPayload({ ...result, status: 'CREATED' }));
  assert.throws(() =>
    validateOwnerResultPayload({
      ...result,
      ownerAggregate: { type: 'callback', id: 'callback-a', version: 1 },
    }),
  );
  assert.throws(() => validateOwnerResultPayload({ ...result, ownerAggregate: undefined }));
  assert.throws(() =>
    validateOwnerResultPayload({
      ...result,
      status: 'REJECTED',
      code: 'OWNER_REJECTED',
      category: 'TERMINAL',
      failureClass: 'NONE',
      retryDisposition: 'DO_NOT_RETRY',
      ownerAggregate: undefined,
    }),
  );
});

test('binds J2 V2 outcome, command and result envelopes to their canonical lineage', () => {
  const command = withOwnerRequestHash(tenant, commandDraft);
  const result: J2OwnerResultPayloadV1 = {
    contractVersion: 1,
    commandId: command.commandId,
    actionKey: command.actionKey,
    requestHash: command.requestHash,
    commandType: command.commandType,
    status: 'ADMITTED',
    code: 'ADMITTED',
    category: 'BUSINESS',
    reasonCode: 'CAMPAIGN_TARGET_ADMITTED',
    failureClass: 'NONE',
    retryDisposition: 'NONE',
    observedAt: '2026-09-11T10:00:01.000Z',
    ownerAggregate: { type: 'campaign_target', id: 'record-a', version: 1 },
  };
  const outcomeEvent: J2KafkaEnvelopeV2<InteractionOutcomePayloadV1> = {
    schemaVersion: 2,
    eventKind: 'CANONICAL',
    eventId: 'event-outcome-a',
    type: J2_EVENT_TYPES.INTERACTION_OUTCOME_RECORDED,
    tenantId: tenant,
    occurredAt: outcome.effectiveAt,
    correlationId: 'correlation-a',
    orderingKey: outcome.interactionId,
    aggregateType: 'interaction_outcome',
    aggregateId: outcome.outcomeId,
    aggregateVersion: outcome.outcomeVersion,
    payload: outcome,
  };
  const commandEvent: J2KafkaEnvelopeV2<typeof command> = {
    schemaVersion: 2,
    eventKind: 'COMMAND',
    eventId: command.commandId,
    type: J2_COMMAND_EVENT_TYPE[command.commandType],
    tenantId: tenant,
    occurredAt: '2026-09-11T10:00:00.500Z',
    correlationId: outcomeEvent.correlationId,
    causationId: outcomeEvent.eventId,
    orderingKey: command.actionKey,
    aggregateType: 'journey_action',
    aggregateId: command.actionKey,
    aggregateVersion: 0,
    payload: command,
  };
  const resultEvent: J2KafkaEnvelopeV2<J2OwnerResultPayloadV1> = {
    schemaVersion: 2,
    eventKind: 'CANONICAL',
    eventId: 'event-result-a',
    type: J2_RESULT_EVENT_TYPE[result.commandType],
    tenantId: tenant,
    occurredAt: result.observedAt,
    correlationId: outcomeEvent.correlationId,
    causationId: commandEvent.eventId,
    orderingKey: result.actionKey,
    aggregateType: 'dialer_command_receipt',
    aggregateId: result.commandId,
    aggregateVersion: 1,
    payload: result,
  };

  assert.deepEqual(assertInteractionOutcomeEnvelope(outcomeEvent), outcomeEvent);
  assert.deepEqual(assertOwnerCommandEnvelope(commandEvent), commandEvent);
  assert.deepEqual(assertOwnerResultEnvelope(resultEvent), resultEvent);
  assert.doesNotThrow(() => assertOwnerCommandCausation(outcomeEvent, commandEvent));
  assert.doesNotThrow(() => assertOwnerResultBinding(commandEvent, resultEvent));
  assert.doesNotThrow(() =>
    assertOwnerResultQueryBinding(
      { contractVersion: 1, actionKey: command.actionKey, requestHash: command.requestHash },
      result,
    ),
  );

  assert.throws(() =>
    assertInteractionOutcomeEnvelope({ ...outcomeEvent, orderingKey: 'wrong-interaction' }),
  );
  assert.throws(() =>
    assertOwnerCommandCausation(outcomeEvent, { ...commandEvent, causationId: 'wrong-event' }),
  );
  assert.throws(() =>
    assertOwnerCommandCausation(outcomeEvent, {
      ...commandEvent,
      payload: {
        ...command,
        sourceOutcome: { ...command.sourceOutcome, outcomeId: outcomeId('outcome-other') },
      },
    }),
  );
  assert.throws(() =>
    assertOwnerResultBinding(commandEvent, {
      ...resultEvent,
      payload: { ...result, requestHash: 'a'.repeat(64) },
    }),
  );
  assert.throws(() =>
    assertOwnerResultEnvelope({ ...resultEvent, aggregateType: 'unknown_command_receipt' }),
  );
  assert.throws(() =>
    assertOwnerResultQueryBinding(
      { contractVersion: 1, actionKey: command.actionKey, requestHash: 'b'.repeat(64) },
      result,
    ),
  );
});

test('owner result envelope builder produces a bound, replay-stable canonical event', () => {
  const command = withOwnerRequestHash(tenant, commandDraft);
  const commandEvent = assertOwnerCommandEnvelope({
    schemaVersion: 2,
    eventKind: 'COMMAND',
    eventId: command.commandId,
    type: J2_COMMAND_EVENT_TYPE[command.commandType],
    tenantId: tenant,
    occurredAt: '2026-09-11T10:00:00.500Z',
    correlationId: 'correlation-a',
    orderingKey: command.actionKey,
    aggregateType: 'journey_action',
    aggregateId: command.actionKey,
    aggregateVersion: 0,
    payload: command,
  });
  const result: J2OwnerResultPayloadV1 = {
    contractVersion: 1,
    commandId: command.commandId,
    actionKey: command.actionKey,
    requestHash: command.requestHash,
    commandType: command.commandType,
    status: 'ADMITTED',
    code: 'ADMITTED',
    category: 'BUSINESS',
    reasonCode: 'CAMPAIGN_TARGET_ADMITTED',
    failureClass: 'NONE',
    retryDisposition: 'NONE',
    observedAt: '2026-09-11T10:00:01.000Z',
    ownerAggregate: { type: 'campaign_target', id: 'record-a', version: 1 },
  };

  const first = createOwnerResultEnvelope(commandEvent, result, '2026-09-11T10:00:02.000Z');
  const replayed = createOwnerResultEnvelope(commandEvent, result, '2026-09-11T10:05:00.000Z');
  assert.deepEqual(assertOwnerResultEnvelope(first), first);
  assert.equal(first.eventId, replayed.eventId, 'redelivery must publish the original event');
  assert.equal(first.causationId, commandEvent.eventId);
  assert.equal(first.correlationId, commandEvent.correlationId);
  assert.equal(first.aggregateType, 'dialer_command_receipt');
  assert.doesNotThrow(() => assertOwnerResultBinding(commandEvent, first));

  assert.throws(() =>
    createOwnerResultEnvelope(
      commandEvent,
      { ...result, requestHash: 'a'.repeat(64) },
      '2026-09-11T10:00:02.000Z',
    ),
  );
});

test('owner answers an action query only from an existing receipt, never by deciding again', async () => {
  const command = withOwnerRequestHash(tenant, commandDraft);
  const stored: J2OwnerResultPayloadV1 = {
    contractVersion: 1,
    commandId: command.commandId,
    actionKey: command.actionKey,
    requestHash: command.requestHash,
    commandType: command.commandType,
    status: 'ADMITTED',
    code: 'ADMITTED',
    category: 'BUSINESS',
    reasonCode: 'CAMPAIGN_TARGET_ADMITTED',
    failureClass: 'NONE',
    retryDisposition: 'NONE',
    observedAt: '2026-09-11T10:00:01.000Z',
    ownerAggregate: { type: 'campaign_target', id: 'record-a', version: 1 },
  };
  const persisted: unknown[] = [];
  const published: Array<J2KafkaEnvelopeV2<J2OwnerResultPayloadV1>> = [];
  let receipt: J2OwnerResultPayloadV1 | undefined;
  const owner = {
    async persistCommand(_tenant: unknown, value: typeof command) {
      persisted.push(value);
      return { status: 'PERSISTED' as const, ...value };
    },
    async queryAction(_tenant: unknown, query: { actionKey: string; requestHash: string }) {
      return receipt && query.requestHash === receipt.requestHash ? receipt : undefined;
    },
  };
  const options = {
    owner: owner as never,
    publish: async (envelope: J2KafkaEnvelopeV2<J2OwnerResultPayloadV1>) => {
      published.push(envelope);
    },
    now: () => new Date('2026-09-11T10:10:00.000Z'),
  };
  const queryEvent = createOwnerActionQueryEnvelope(
    tenant,
    { contractVersion: 1, actionKey: command.actionKey, requestHash: command.requestHash },
    { eventId: 'query-a', correlationId: 'correlation-a', occurredAt: '2026-09-11T10:09:00.000Z' },
  );
  assert.deepEqual(assertOwnerActionQueryEnvelope(queryEvent), queryEvent);
  assert.throws(() => assertOwnerActionQueryEnvelope({ ...queryEvent, orderingKey: 'other' }));

  assert.deepEqual(await processOwnerCommandEvent(queryEvent, options), {
    outcome: 'QUERY_NO_RECEIPT',
  });
  assert.equal(persisted.length, 0, 'a query must not become the creation of an effect');
  assert.equal(published.length, 0);

  receipt = stored;
  assert.deepEqual(await processOwnerCommandEvent(queryEvent, options), {
    outcome: 'QUERY_ANSWERED',
    commandId: command.commandId,
  });
  assert.equal(published.length, 1);
  assert.equal(published[0]!.eventId, `${command.commandId}:result`);
  assert.equal(published[0]!.causationId, 'query-a');
  assert.equal(persisted.length, 0);

  assert.deepEqual(
    await processOwnerCommandEvent(
      { ...queryEvent, payload: { ...queryEvent.payload, requestHash: 'not-a-hash' } },
      options,
    ),
    { outcome: 'QUARANTINED', code: 'PAYLOAD_VALIDATION_FAILED' },
  );
});

test('validates sanitized owner action query and freezes every error mapping', () => {
  const command = withOwnerRequestHash(tenant, commandDraft);
  assert.deepEqual(
    validateOwnerActionQuery({
      contractVersion: 1,
      actionKey: command.actionKey,
      requestHash: command.requestHash,
    }),
    {
      contractVersion: 1,
      actionKey: command.actionKey,
      requestHash: command.requestHash,
    },
  );
  assert.equal(J2_ERROR_CONTRACT.OWNER_ACK_UNKNOWN.retryDisposition, 'RECONCILE');
  assert.equal(J2_ERROR_CONTRACT.OWNER_UNAVAILABLE.retryDisposition, 'RETRY_SAME_IDENTITY');
  assert.equal(J2_ERROR_CONTRACT.ACTION_TOO_LATE.retryDisposition, 'DO_NOT_RETRY');
  assert.equal(
    J2_COMMAND_EVENT_TYPE.ADMIT_CAMPAIGN_TARGET,
    J2_EVENT_TYPES.CAMPAIGN_TARGET_ADMISSION_REQUESTED,
  );
  assert.equal(
    J2_RESULT_EVENT_TYPE.ADMIT_CAMPAIGN_TARGET,
    J2_EVENT_TYPES.CAMPAIGN_TARGET_ADMISSION_COMPLETED,
  );
});
