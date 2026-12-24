/** #1331: in-memory endpoints and bots for the review harness (`?view=flows&section=automation`). */
import { sampleSimulatorScript } from '@d-contact/flow-engine';
import { FlowApiError } from './api.js';
import type { AutomationApi, AutomationParticipant, FlowConnection } from './automation-api.js';

const idOf = (n: number) => `88888888-8888-4888-8888-${String(n).padStart(12, '0')}`;
/** the endpoint and bots the sample flows use */
export const CONNECTION_ORDERS = idOf(1);
export const PARTICIPANT_PRACTICE = idOf(11);
export const PARTICIPANT_OUTSIDE = idOf(12);
export const PARTICIPANT_VOICE = idOf(13);

export function createFakeAutomationApi(canEdit: boolean): AutomationApi & {
  /** the lists as the options of the Designer see them */
  snapshot(): { connections: FlowConnection[]; participants: AutomationParticipant[] };
} {
  const at = '2026-12-18T09:00:00.000Z';
  let next = 30;
  const secret = () =>
    `dcs_${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`;
  let connections: FlowConnection[] = [
    {
      id: CONNECTION_ORDERS,
      name: 'Order system',
      baseUrl: 'https://orders.example.com/api',
      timeoutMs: 5000,
      enabled: true,
      revision: 1,
      secretHint: 'x7Qa',
      updatedAt: at,
    },
    {
      id: idOf(2),
      name: 'Bot platform of the marketing team (old)',
      baseUrl: 'https://bots.example.net/v1/webhooks/d-contact/very-long-path-to-check-wrapping',
      timeoutMs: 20000,
      enabled: false,
      revision: 3,
      secretHint: 'P0c9',
      updatedAt: at,
    },
  ];
  let participants: AutomationParticipant[] = [
    {
      id: PARTICIPANT_PRACTICE,
      name: 'Practice bot',
      kind: 'SIMULATOR',
      connectionId: null,
      dialNumber: null,
      script: sampleSimulatorScript(),
      redact: [],
      monthlySessionLimit: null,
      sessionsThisMonth: 12,
      enabled: true,
      revision: 1,
      updatedAt: at,
    },
    {
      id: PARTICIPANT_OUTSIDE,
      name: 'Billing assistant',
      kind: 'EXTERNAL_HTTP',
      connectionId: CONNECTION_ORDERS,
      dialNumber: null,
      script: null,
      redact: ['PHONE', 'EMAIL', 'NATIONAL_ID', 'CARD'],
      monthlySessionLimit: 5000,
      sessionsThisMonth: 4870,
      enabled: true,
      revision: 2,
      updatedAt: at,
    },
    {
      id: PARTICIPANT_VOICE,
      name: 'Phone assistant',
      kind: 'VOICE_SIP',
      connectionId: CONNECTION_ORDERS,
      dialNumber: '021000099',
      script: null,
      redact: ['PHONE', 'EMAIL', 'NATIONAL_ID', 'CARD'],
      monthlySessionLimit: 1000,
      sessionsThisMonth: 31,
      enabled: true,
      revision: 1,
      updatedAt: at,
    },
  ];
  const fail = (status: number, code: string, field?: string): never => {
    throw new FlowApiError(status, code, field);
  };
  const run = <T>(work: () => T) =>
    new Promise<T>((resolve, reject) => {
      setTimeout(() => {
        try {
          resolve(structuredClone(work()));
        } catch (error) {
          reject(error as Error);
        }
      }, 120);
    });
  const edit = () => (canEdit ? undefined : fail(403, 'FORBIDDEN'));
  const taken = (
    list: { id: string; name: string }[],
    name: string | undefined,
    except?: string,
  ) => {
    if (
      name !== undefined &&
      list.some(
        (item) => item.id !== except && item.name.toLowerCase() === name.trim().toLowerCase(),
      )
    )
      fail(409, 'NAME_TAKEN', 'name');
  };
  const url = (value: string | undefined) => {
    if (value === undefined) return undefined;
    try {
      const parsed = new URL(value);
      if (parsed.protocol !== 'https:') throw new Error('http');
      return value.replace(/\/+$/, '');
    } catch {
      return fail(400, 'VALIDATION_FAILED', 'baseUrl');
    }
  };
  return {
    snapshot: () => structuredClone({ connections, participants }),
    list: () => run(() => ({ canEdit, secretsAvailable: true, connections, participants })),
    createConnection: (body) =>
      run(() => {
        edit();
        taken(connections, body.name);
        const value = secret();
        const connection: FlowConnection = {
          id: idOf(next++),
          name: body.name?.trim() ?? fail(400, 'VALIDATION_FAILED', 'name'),
          baseUrl: url(body.baseUrl) ?? fail(400, 'VALIDATION_FAILED', 'baseUrl'),
          timeoutMs: body.timeoutMs ?? 5000,
          enabled: true,
          revision: 1,
          secretHint: value.slice(-4),
          updatedAt: new Date().toISOString(),
        };
        connections = [...connections, connection];
        return { connection, secret: value };
      }),
    updateConnection: (id, body) =>
      run(() => {
        edit();
        const current = connections.find((item) => item.id === id) ?? fail(404, 'NOT_FOUND');
        if (current.revision !== body.expectedRevision) fail(409, 'REVISION_CONFLICT');
        taken(connections, body.name, id);
        const connection: FlowConnection = {
          ...current,
          ...(body.name !== undefined ? { name: body.name.trim() } : {}),
          ...(body.baseUrl !== undefined ? { baseUrl: url(body.baseUrl)! } : {}),
          ...(body.timeoutMs !== undefined ? { timeoutMs: body.timeoutMs } : {}),
          ...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
          revision: current.revision + 1,
          updatedAt: new Date().toISOString(),
        };
        connections = connections.map((item) => (item.id === id ? connection : item));
        return { connection };
      }),
    rotateSecret: (id, body) =>
      run(() => {
        edit();
        const current = connections.find((item) => item.id === id) ?? fail(404, 'NOT_FOUND');
        if (current.revision !== body.expectedRevision) fail(409, 'REVISION_CONFLICT');
        const value = secret();
        const connection = {
          ...current,
          secretHint: value.slice(-4),
          revision: current.revision + 1,
        };
        connections = connections.map((item) => (item.id === id ? connection : item));
        return { connection, secret: value };
      }),
    createParticipant: (body) =>
      run(() => {
        edit();
        taken(participants, body.name);
        const participant: AutomationParticipant = {
          id: idOf(next++),
          name: body.name?.trim() ?? fail(400, 'VALIDATION_FAILED', 'name'),
          kind: body.kind ?? fail(400, 'VALIDATION_FAILED', 'kind'),
          connectionId: body.connectionId ?? null,
          dialNumber: body.dialNumber ?? null,
          script: body.script ?? null,
          redact: body.redact ?? [],
          monthlySessionLimit: body.monthlySessionLimit ?? null,
          sessionsThisMonth: 0,
          enabled: body.enabled ?? true,
          revision: 1,
          updatedAt: new Date().toISOString(),
        };
        participants = [...participants, participant];
        return { participant };
      }),
    updateParticipant: (id, body) =>
      run(() => {
        edit();
        const current = participants.find((item) => item.id === id) ?? fail(404, 'NOT_FOUND');
        if (current.revision !== body.expectedRevision) fail(409, 'REVISION_CONFLICT');
        taken(participants, body.name, id);
        const { expectedRevision: _revision, ...changes } = body;
        const participant: AutomationParticipant = {
          ...current,
          ...(Object.fromEntries(
            Object.entries(changes).filter(([, value]) => value !== undefined),
          ) as Partial<AutomationParticipant>),
          revision: current.revision + 1,
          updatedAt: new Date().toISOString(),
        };
        participants = participants.map((item) => (item.id === id ? participant : item));
        return { participant };
      }),
  };
}
