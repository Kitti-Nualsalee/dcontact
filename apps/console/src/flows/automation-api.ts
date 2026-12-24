/**
 * #1331: client of `/api/v1/flow-automation` — the endpoints flows call and the bots BOT steps hand a
 * chat to. Errors are a closed code, like the rest of the Flow API.
 */
import type { SimulatorScript } from '@d-contact/flow-engine';

export const REDACT_KINDS = ['PHONE', 'EMAIL', 'NATIONAL_ID', 'CARD'] as const;
export type RedactKind = (typeof REDACT_KINDS)[number];

export interface FlowConnection {
  id: string;
  name: string;
  baseUrl: string;
  timeoutMs: number;
  enabled: boolean;
  revision: number;
  /** last four characters of the secret, to tell which one the endpoint holds */
  secretHint: string | null;
  updatedAt: string;
}

export type ParticipantKind = 'SIMULATOR' | 'EXTERNAL_HTTP' | 'VOICE_SIP';

export interface AutomationParticipant {
  id: string;
  name: string;
  kind: ParticipantKind;
  connectionId: string | null;
  /** #1365 the outside number a voice bot is called at */
  dialNumber: string | null;
  script: SimulatorScript | null;
  redact: RedactKind[];
  monthlySessionLimit: number | null;
  sessionsThisMonth: number;
  enabled: boolean;
  revision: number;
  updatedAt: string;
}

export interface AutomationList {
  canEdit: boolean;
  /** false when the deployment has no key to keep secrets with: endpoints cannot be added */
  secretsAvailable: boolean;
  connections: FlowConnection[];
  participants: AutomationParticipant[];
}

export interface ConnectionInput {
  name?: string;
  baseUrl?: string;
  timeoutMs?: number;
  enabled?: boolean;
}

export interface ParticipantInput {
  name?: string;
  kind?: ParticipantKind;
  connectionId?: string | null;
  dialNumber?: string | null;
  script?: SimulatorScript | null;
  redact?: RedactKind[];
  monthlySessionLimit?: number | null;
  enabled?: boolean;
}

export interface AutomationApi {
  list(): Promise<AutomationList>;
  /** the secret is in this answer only */
  createConnection(body: ConnectionInput): Promise<{ connection: FlowConnection; secret: string }>;
  updateConnection(
    id: string,
    body: ConnectionInput & { expectedRevision: number },
  ): Promise<{ connection: FlowConnection }>;
  rotateSecret(
    id: string,
    body: { expectedRevision: number },
  ): Promise<{ connection: FlowConnection; secret: string }>;
  createParticipant(body: ParticipantInput): Promise<{ participant: AutomationParticipant }>;
  updateParticipant(
    id: string,
    body: ParticipantInput & { expectedRevision: number },
  ): Promise<{ participant: AutomationParticipant }>;
}

export function createAutomationApi(
  send: (method: 'GET' | 'POST' | 'PATCH', path: string, body?: object) => Promise<Response>,
): AutomationApi {
  const json = async <T>(response: Promise<Response>) => (await (await response).json()) as T;
  const at = (kind: string, id: string) => `/flow-automation/${kind}/${encodeURIComponent(id)}`;
  return {
    list: () => json(send('GET', '/flow-automation')),
    createConnection: (body) => json(send('POST', '/flow-automation/connections', body)),
    updateConnection: (id, body) => json(send('PATCH', at('connections', id), body)),
    rotateSecret: (id, body) => json(send('POST', `${at('connections', id)}/secret`, body)),
    createParticipant: (body) => json(send('POST', '/flow-automation/participants', body)),
    updateParticipant: (id, body) => json(send('PATCH', at('participants', id), body)),
  };
}
