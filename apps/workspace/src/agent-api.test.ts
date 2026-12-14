import assert from 'node:assert/strict';
import test from 'node:test';
import { createAgentWorkspaceApi, workspaceSocketUrl } from './agent-api.js';

test('Agent API sends only the bearer token and does not accept tenant/user from the browser', async () => {
  const requests: { input: string; init?: RequestInit }[] = [];
  const api = createAgentWorkspaceApi({
    baseUrl: 'https://api.example',
    accessToken: () => 'access-token-in-memory',
    fetch: async (input, init) => {
      requests.push({ input: input.toString(), init });
      return new Response(
        JSON.stringify({
          agent: { id: 'agent-1', displayName: 'Agent One', extension: '1000', state: 'OFFLINE' },
          interaction: null,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    },
  });

  const snapshot = await api.snapshot();
  await api.sipCredentials('96e31bf3-14f2-4ab3-a286-a82c1cbab4a8');
  await api.submitWrapup({
    interactionId: '9a8a5477-aa53-4254-ae68-a21ab64cc2bb',
    disposition: 'CUSTOMER_ASSISTED',
    commandId: '04e5b24d-f298-4e5e-83d9-2cadfd7ed204',
  });

  assert.equal(snapshot.agent.id, 'agent-1');
  assert.equal(requests[0]?.input, 'https://api.example/api/v1/workspace/agent/snapshot');
  assert.deepEqual(requests[0]?.init?.headers, { authorization: 'Bearer access-token-in-memory' });
  assert.equal(requests[1]?.input, 'https://api.example/api/v1/workspace/agent/sip-credentials');
  assert.deepEqual(requests[1]?.init?.headers, {
    authorization: 'Bearer access-token-in-memory',
    'x-work-session-lease-id': '96e31bf3-14f2-4ab3-a286-a82c1cbab4a8',
  });
  assert.equal(
    requests[2]?.input,
    'https://api.example/api/v1/workspace/agent/interactions/9a8a5477-aa53-4254-ae68-a21ab64cc2bb/wrapup',
  );
  assert.equal(requests[2]?.init?.method, 'POST');
  assert.deepEqual(JSON.parse(requests[2]?.init?.body as string), {
    disposition: 'CUSTOMER_ASSISTED',
    commandId: '04e5b24d-f298-4e5e-83d9-2cadfd7ed204',
  });
});

test('Agent API rejects calls when there is no access token in memory', async () => {
  const api = createAgentWorkspaceApi({
    baseUrl: 'https://api.example',
    accessToken: () => undefined,
    fetch: async () => new Response(),
  });

  await assert.rejects(api.snapshot(), /authenticated access token/);
});

test('opening for calls sends the lease and waits for the AVAILABLE acknowledgement from the server', async () => {
  let sent: RequestInit | undefined;
  const api = createAgentWorkspaceApi({
    baseUrl: 'https://api.example',
    accessToken: () => 'access-token-in-memory',
    fetch: async (input, init) => {
      assert.equal(String(input), 'https://api.example/api/v1/workspace/agent/availability');
      sent = init;
      return new Response(JSON.stringify({ state: 'AVAILABLE' }));
    },
  });
  await api.becomeAvailable('current-lease');
  assert.equal(sent?.method, 'POST');
  assert.deepEqual(sent?.headers, {
    authorization: 'Bearer access-token-in-memory',
    'content-type': 'application/json',
    'x-work-session-lease-id': 'current-lease',
  });
  assert.deepEqual(JSON.parse(String(sent?.body)), { state: 'AVAILABLE' });
});

test('opening for calls through embedded authorizedFetch and rejecting a wrong error/ack', async () => {
  for (const [status, body] of [
    [403, { code: 'WORK_SESSION_CHANGED' }],
    [200, { state: 'OFFLINE' }],
    [200, null],
  ] as const) {
    const api = createAgentWorkspaceApi({
      baseUrl: 'https://api.example',
      accessToken: () => undefined,
      authorizedFetch: async (_url, init) => {
        assert.equal(new Headers(init.headers).get('x-work-session-lease-id'), 'embedded-lease');
        return new Response(JSON.stringify(body), { status });
      },
    });
    await assert.rejects(api.becomeAvailable('embedded-lease'));
  }
});

test('Workspace live events use the D-Contact WebSocket without putting a token in the URL', () => {
  assert.equal(
    workspaceSocketUrl('https://api.example/anything?access_token=must-not-survive'),
    'wss://api.example/api/v1/workspace-session',
  );
  assert.equal(
    workspaceSocketUrl('http://localhost:3000'),
    'ws://localhost:3000/api/v1/workspace-session',
  );
});

test('#956 opening a case sends commandId and the draft to the case API, and an error carries the code from the server', async () => {
  const requests: { input: string; init?: RequestInit }[] = [];
  let reply: Response = new Response(JSON.stringify({ caseId: 'case-1', version: 1 }), {
    status: 201,
  });
  const api = createAgentWorkspaceApi({
    baseUrl: 'https://api.example',
    accessToken: () => 'token',
    fetch: async (input, init) => {
      requests.push({ input: input.toString(), init });
      return reply;
    },
  });

  const opened = await api.openCase!({
    interactionId: '9a8a5477-aa53-4254-ae68-a21ab64cc2bb',
    subject: 'Request device replacement',
    note: 'Waiting for warehouse confirmation',
    commandId: '04e5b24d-f298-4e5e-83d9-2cadfd7ed204',
  });
  assert.deepEqual(opened, { caseId: 'case-1', version: 1 });
  assert.equal(requests[0]?.input, 'https://api.example/api/v1/workspace/agent/cases');
  assert.equal(requests[0]?.init?.method, 'POST');
  assert.deepEqual(JSON.parse(String(requests[0]?.init?.body)), {
    commandId: '04e5b24d-f298-4e5e-83d9-2cadfd7ed204',
    interactionId: '9a8a5477-aa53-4254-ae68-a21ab64cc2bb',
    subject: 'Request device replacement',
    note: 'Waiting for warehouse confirmation',
  });

  reply = new Response(JSON.stringify({ code: 'CONTACT_REQUIRED' }), { status: 409 });
  await assert.rejects(
    api.openCase!({
      interactionId: '9a8a5477-aa53-4254-ae68-a21ab64cc2bb',
      subject: 'x',
      note: 'y',
      commandId: '04e5b24d-f298-4e5e-83d9-2cadfd7ed204',
    }),
    (error: unknown) =>
      error instanceof Error && 'code' in error && error.code === 'CONTACT_REQUIRED',
  );

  reply = new Response(
    JSON.stringify({ items: [{ userId: 'u-1', displayName: 'Alice' }, { userId: 2 }] }),
    { status: 200 },
  );
  assert.deepEqual(await api.caseTeamAgents!(), [{ userId: 'u-1', displayName: 'Alice' }]);
  assert.equal(
    requests.at(-1)?.input,
    'https://api.example/api/v1/workspace/agent/cases/team-agents',
  );
});

function dispositionApi(respond: (url: string, init?: RequestInit) => Response) {
  const requests: { url: string; body?: unknown }[] = [];
  const api = createAgentWorkspaceApi({
    baseUrl: 'https://api.example',
    accessToken: () => 'token',
    fetch: async (input, init) => {
      const url = input.toString();
      requests.push({ url, body: init?.body ? JSON.parse(init.body as string) : undefined });
      return respond(url, init);
    },
  });
  return { api, requests };
}

const resultJson = {
  interactionId: 'i1',
  policyVersion: 1,
  state: 'COMPLETED',
  disposition: 'FOLLOW_UP_REQUIRED',
  dispositionId: 'd1',
  dispositionCode: 'CALL_BACK',
  dispositionName: { th: 'TH', en: 'Call back' },
  note: 'n',
  recordedAt: '2026-12-14T03:00:00.000Z',
  legacy: false,
};

test('AM3 dispositions: 404 means the flag is off, a body is validated and a bad one is refused', async () => {
  const off = dispositionApi(() => new Response('{}', { status: 404 }));
  assert.equal(await off.api.dispositionChoices!('i1'), null);
  assert.equal(
    off.requests[0]?.url,
    'https://api.example/api/v1/workspace/agent/interactions/i1/dispositions',
  );
  const down = dispositionApi(() => new Response('{}', { status: 500 }));
  await assert.rejects(down.api.dispositionChoices!('i1'));
  const ok = dispositionApi(
    () =>
      new Response(
        JSON.stringify({
          required: false,
          defaultDispositionId: 'gone',
          dispositions: [
            {
              id: 'd1',
              code: 'X',
              name: { th: 'TH', en: 'A' },
              category: null,
              outcomeKind: 'CUSTOMER_ASSISTED',
              extra: 1,
            },
          ],
        }),
        { status: 200 },
      ),
  );
  const choices = await ok.api.dispositionChoices!('i1');
  assert.equal(choices?.dispositions[0]?.id, 'd1');
  assert.equal(choices?.defaultDispositionId, null, 'a default that is not listed is ignored');
  const bad = dispositionApi(
    () => new Response(JSON.stringify({ required: true, dispositions: [{ id: 1 }] })),
  );
  await assert.rejects(bad.api.dispositionChoices!('i1'));
});

test('AM3 wrap-up v1 body carries exactly one of kind, dispositionId or neither, and results keep the new fields', async () => {
  const { api, requests } = dispositionApi(() => new Response(JSON.stringify(resultJson)));
  const base = { interactionId: 'i1', note: 'n', commandId: 'c1' };
  const result = await api.submitWrapupV1!({ ...base, dispositionId: 'd1' });
  await api.submitWrapupV1!({ ...base, disposition: 'FOLLOW_UP_REQUIRED' });
  await api.submitWrapupV1!(base);
  assert.deepEqual(
    requests.map((entry) => entry.body),
    [
      { dispositionId: 'd1', note: 'n', commandId: 'c1' },
      { disposition: 'FOLLOW_UP_REQUIRED', note: 'n', commandId: 'c1' },
      { note: 'n', commandId: 'c1' },
    ],
  );
  assert.equal(result.dispositionName?.en, 'Call back');
});

test('AM3 the saved result is read without the new fields too (older server)', async () => {
  const { dispositionId, dispositionCode, dispositionName, ...old } = resultJson;
  void [dispositionId, dispositionCode, dispositionName];
  const { api } = dispositionApi(() => new Response(JSON.stringify(old)));
  const result = await api.wrapupResult!('i1');
  assert.equal(result.dispositionName, undefined);
});
