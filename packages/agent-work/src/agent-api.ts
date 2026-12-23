/**
 * The Agent endpoints the phone uses when it holds the work session itself (#1115, ADR-039 §5). Same API as
 * Workspace: the token of the `dphone-mobile` client carries the Agent role, and every call that changes work names
 * the lease in `x-work-session-lease-id`. Responses are checked before use; anything else is an error.
 */
import { parseFlowData, type FlowDataItem } from '../../device-protocol/src/call-work';

export type AgentState = 'OFFLINE' | 'AVAILABLE' | 'RESERVED' | 'BUSY' | 'ACW' | 'BREAK';
export type InteractionState = 'ASSIGNED' | 'ACTIVE' | 'WRAPUP';
/**
 * how the queue of the call takes its wrap-up: `VOICE_NOTE_V1` = outcome + note (`wrapup-v1`), `LEGACY` = outcome only
 * (`wrapup`). It is per call, not per deployment, so the phone follows it like Workspace does
 */
export type WrapupPolicy = 'LEGACY' | 'VOICE_NOTE_V1';

export interface AgentSnapshot {
  state: AgentState;
  reasonCode: string | null;
  /** why the system itself set Not Ready; null when a person did */
  systemReason: 'MISSED_OFFERS' | 'WORK_CLOSED' | null;
  /** the voice call this Agent has in hand, if any */
  interaction: {
    id: string;
    state: InteractionState;
    caller: string | null;
    /** which offer of the call this is (its expiry); null once answered */
    offer: string | null;
    wrapupPolicy: WrapupPolicy;
    /** the system calls the customer: a callback or a campaign record */
    outbound: boolean;
    callback: boolean;
    /** #1359: the Agent dialled it; it stays ASSIGNED until the customer answers */
    clickToCall?: boolean;
    queue: string | null;
    /** #1248 what the voice flow gathered before the call reached the Agent */
    flowData: FlowDataItem[];
  } | null;
  /** what this deployment has switched on for the Work tab (`capabilities` of the snapshot) */
  features: { callbacks: boolean; preview: boolean; webchat: boolean };
}

/** #1340 a chat (web chat or LINE) whose result the Agent still has to save; chats always use the note wrap-up */
export interface ChatWrapup {
  id: string;
  channel: 'WEBCHAT' | 'LINE';
  /** what the chat is called on screen (the visitor label or the LINE name), as the server gave it */
  label: string;
  queue: string | null;
}

export interface NotReadyReason {
  code: string;
  labelTh: string;
  labelEn: string;
}

export type Disposition = 'CUSTOMER_ASSISTED' | 'FOLLOW_UP_REQUIRED';
export const DISPOSITIONS: readonly Disposition[] = ['CUSTOMER_ASSISTED', 'FOLLOW_UP_REQUIRED'];

/** AM3: a tenant disposition the Agent may choose, from the set the work's queue uses */
export interface DispositionChoice {
  id: string;
  code: string;
  name: { th: string; en: string };
  category: string | null;
  outcomeKind: Disposition;
}

export interface DispositionChoices {
  required: boolean;
  defaultDispositionId: string | null;
  dispositions: DispositionChoice[];
  /** AM2.2: the note the queue starts its Agents with */
  noteTemplate?: string;
  /** AM2.2: when the queue's time limit closes this call, on this phone's clock */
  closesAt?: number;
}

export function parseDispositionChoices(value: unknown): DispositionChoices {
  const body = value as
    | {
        required?: unknown;
        defaultDispositionId?: unknown;
        dispositions?: unknown;
        afterWork?: { noteTemplate?: unknown; closesInSec?: unknown };
      }
    | undefined;
  if (!body || typeof body.required !== 'boolean' || !Array.isArray(body.dispositions))
    throw new AgentApiError(502, 'MALFORMED_DISPOSITIONS');
  const dispositions = body.dispositions.map((item: unknown): DispositionChoice => {
    const entry = item as Record<string, unknown> | null;
    const name = entry?.name as { th?: unknown; en?: unknown } | undefined;
    if (
      !entry ||
      typeof entry.id !== 'string' ||
      typeof entry.code !== 'string' ||
      typeof name?.th !== 'string' ||
      typeof name.en !== 'string' ||
      !DISPOSITIONS.includes(entry.outcomeKind as Disposition)
    )
      throw new AgentApiError(502, 'MALFORMED_DISPOSITIONS');
    return {
      id: entry.id,
      code: entry.code,
      name: { th: name.th, en: name.en },
      category: typeof entry.category === 'string' && entry.category ? entry.category : null,
      outcomeKind: entry.outcomeKind as Disposition,
    };
  });
  const wanted = typeof body.defaultDispositionId === 'string' ? body.defaultDispositionId : null;
  return {
    required: body.required,
    defaultDispositionId: dispositions.some((item) => item.id === wanted) ? wanted : null,
    dispositions,
    ...(typeof body.afterWork?.noteTemplate === 'string' && body.afterWork.noteTemplate
      ? { noteTemplate: body.afterWork.noteTemplate }
      : {}),
    ...(typeof body.afterWork?.closesInSec === 'number'
      ? { closesAt: Date.now() + body.afterWork.closesInSec * 1000 }
      : {}),
  };
}
export const NOTE_MAX = 2000;

export class AgentApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    /** the detail the server gave, e.g. why Contact Governance said no */
    readonly field?: string,
  ) {
    super(code);
  }
}

const STATES: readonly AgentState[] = ['OFFLINE', 'AVAILABLE', 'RESERVED', 'BUSY', 'ACW', 'BREAK'];
const INTERACTION_STATES: readonly InteractionState[] = ['ASSIGNED', 'ACTIVE', 'WRAPUP'];
const CODE = /^[A-Z][A-Z0-9_]{1,31}$/;

export function parseSnapshot(value: unknown): AgentSnapshot {
  const body = (value ?? {}) as {
    capabilities?: {
      agentCallbacksV1?: unknown;
      outboundPreviewV1?: unknown;
      webchatV1?: unknown;
    } | null;
    agent?: { state?: unknown; reasonCode?: unknown; systemReason?: unknown };
    interaction?: {
      id?: unknown;
      state?: unknown;
      caller?: unknown;
      offerExpiresAt?: unknown;
      voiceWrapupPolicy?: unknown;
      direction?: unknown;
      callback?: unknown;
      clickToCall?: unknown;
      queue?: { name?: unknown } | null;
      flowData?: unknown;
    } | null;
  };
  const state = body.agent?.state;
  if (!STATES.includes(state as AgentState)) throw new AgentApiError(502, 'MALFORMED_SNAPSHOT');
  const raw = body.interaction;
  const interaction =
    raw && typeof raw.id === 'string' && INTERACTION_STATES.includes(raw.state as InteractionState)
      ? {
          id: raw.id,
          state: raw.state as InteractionState,
          caller: typeof raw.caller === 'string' ? raw.caller.slice(0, 64) : null,
          offer:
            raw.state === 'ASSIGNED' && typeof raw.offerExpiresAt === 'string'
              ? raw.offerExpiresAt
              : null,
          // the server's default is LEGACY too: anything else is not a note wrap-up
          wrapupPolicy: (raw.voiceWrapupPolicy === 'VOICE_NOTE_V1'
            ? 'VOICE_NOTE_V1'
            : 'LEGACY') as WrapupPolicy,
          outbound: raw.direction === 'OUTBOUND',
          callback: raw.callback === true,
          ...(raw.clickToCall === true ? { clickToCall: true } : {}),
          queue: typeof raw.queue?.name === 'string' ? raw.queue.name.slice(0, 120) : null,
          flowData: parseFlowData(raw.flowData),
        }
      : null;
  return {
    state: state as AgentState,
    reasonCode: typeof body.agent?.reasonCode === 'string' ? body.agent.reasonCode : null,
    systemReason:
      state === 'BREAK' &&
      (body.agent?.systemReason === 'MISSED_OFFERS' || body.agent?.systemReason === 'WORK_CLOSED')
        ? body.agent.systemReason
        : null,
    interaction,
    features: {
      callbacks: body.capabilities?.agentCallbacksV1 === 1,
      preview: body.capabilities?.outboundPreviewV1 === 1,
      webchat: body.capabilities?.webchatV1 === 1,
    },
  };
}

/** the chats of the Agent that wait for their result (`GET workspace/agent/webchat`), oldest first as the server lists them */
export function parseChatWrapups(value: unknown): ChatWrapup[] {
  const chats = (value as { chats?: unknown } | undefined)?.chats;
  if (!Array.isArray(chats)) throw new AgentApiError(502, 'MALFORMED_CHATS');
  return chats.flatMap((item: unknown): ChatWrapup[] => {
    const chat = item as Record<string, unknown> | null;
    if (
      !chat ||
      chat.state !== 'WRAPUP' ||
      typeof chat.interactionId !== 'string' ||
      (chat.channel !== 'WEBCHAT' && chat.channel !== 'LINE')
    )
      return [];
    return [
      {
        id: chat.interactionId,
        channel: chat.channel,
        label: typeof chat.visitorLabel === 'string' ? chat.visitorLabel.slice(0, 64) : '',
        queue: typeof chat.queueName === 'string' ? chat.queueName.slice(0, 120) : null,
      },
    ];
  });
}

export function parseReasons(value: unknown): NotReadyReason[] {
  const reasons = (value as { reasons?: unknown } | undefined)?.reasons;
  if (!Array.isArray(reasons)) throw new AgentApiError(502, 'MALFORMED_REASONS');
  return reasons
    .filter(
      (item): item is NotReadyReason =>
        typeof item === 'object' &&
        item !== null &&
        typeof item.code === 'string' &&
        CODE.test(item.code) &&
        typeof item.labelTh === 'string' &&
        typeof item.labelEn === 'string',
    )
    .map(({ code, labelTh, labelEn }) => ({ code, labelTh, labelEn }));
}

/** `reasonRequired` is missing from an older server: a reason is required then, as it always was */
export function parseReasonRequired(value: unknown): boolean {
  return (value as { reasonRequired?: unknown } | undefined)?.reasonRequired !== false;
}

/** the note the server accepts: 1–2000 characters after trimming */
export function wrapupNote(note: string): string | undefined {
  const trimmed = note.trim();
  return trimmed.length >= 1 && Array.from(trimmed).length <= NOTE_MAX ? trimmed : undefined;
}

export interface AgentApiOptions {
  apiUrl: string;
  /** a fetch that adds the current access token */
  authorizedFetch(url: string, init: RequestInit): Promise<Response>;
}

export function createAgentApi(options: AgentApiOptions) {
  const base = options.apiUrl.replace(/\/$/, '');
  const call = async (path: string, init: RequestInit = {}): Promise<unknown> => {
    const response = await options.authorizedFetch(`${base}${path}`, {
      ...init,
      headers: { accept: 'application/json', ...(init.headers as Record<string, string>) },
    });
    const body: unknown = await response.json().catch(() => undefined);
    if (!response.ok) {
      const code = (body as { code?: unknown } | undefined)?.code;
      throw new AgentApiError(response.status, typeof code === 'string' ? code : 'REQUEST_FAILED');
    }
    return body;
  };
  const json = (method: string, leaseId: string | undefined, body: unknown): RequestInit => ({
    method,
    headers: {
      'content-type': 'application/json',
      ...(leaseId ? { 'x-work-session-lease-id': leaseId } : {}),
    },
    body: JSON.stringify(body),
  });

  return {
    async snapshot(): Promise<AgentSnapshot> {
      return parseSnapshot(await call('/api/v1/workspace/agent/snapshot'));
    },
    /** #1340 chats waiting for their result; an empty list when the deployment has no chat (404) */
    async chatWrapups(): Promise<ChatWrapup[]> {
      try {
        return parseChatWrapups(await call('/api/v1/workspace/agent/webchat'));
      } catch (error) {
        if (error instanceof AgentApiError && error.status === 404) return [];
        throw error;
      }
    },
    async notReadyReasons(): Promise<NotReadyReason[]> {
      return parseReasons(await call('/api/v1/workspace/agent/not-ready-reasons'));
    },
    /** #1340 the reasons and whether the tenant's agent policy makes the Agent choose one (`notReadyReasonRequired`) */
    async notReadyPolicy(): Promise<{ reasons: NotReadyReason[]; reasonRequired: boolean }> {
      const body = await call('/api/v1/workspace/agent/not-ready-reasons');
      return { reasons: parseReasons(body), reasonRequired: parseReasonRequired(body) };
    },
    /** AVAILABLE, Not Ready (with a reason of the tenant; none only when the policy lets it), or OFFLINE */
    async setState(
      leaseId: string,
      next: { state: 'AVAILABLE' } | { state: 'OFFLINE' } | { state: 'BREAK'; reasonCode?: string },
    ): Promise<void> {
      if (next.state === 'BREAK' && next.reasonCode !== undefined && !CODE.test(next.reasonCode))
        throw new AgentApiError(400, 'VALIDATION_FAILED');
      await call('/api/v1/workspace/agent/availability', json('POST', leaseId, next));
    },
    /** makes this phone the voice device of the lease it holds */
    async attachDevice(leaseId: string, deviceId: string): Promise<void> {
      await call(
        '/api/v1/workspace/agent/voice-devices/active',
        json('PUT', leaseId, { deviceId, expectedDeviceId: null }),
      );
    },
    /** outcome + note (`wrapup-v1`) or outcome only (`wrapup`), as the call's queue asks */
    async wrapup(input: {
      interactionId: string;
      policy: WrapupPolicy;
      /** the outcome kind (LEGACY, or no dispositions on this deployment); never with `dispositionId` */
      disposition?: Disposition;
      /** AM3: a tenant disposition; neither field = the queue default applies (wrapup-v1 only) */
      dispositionId?: string;
      note: string;
      commandId: string;
      /** AM2.2: the time limit passed; what the Agent had is saved, also without a note (wrapup-v1 only) */
      timedOut?: boolean;
    }): Promise<void> {
      if (input.disposition && input.dispositionId)
        throw new AgentApiError(400, 'VALIDATION_FAILED');
      if (input.disposition && !DISPOSITIONS.includes(input.disposition))
        throw new AgentApiError(400, 'VALIDATION_FAILED');
      if (input.policy === 'LEGACY' && !input.disposition)
        throw new AgentApiError(400, 'VALIDATION_FAILED');
      const path = `/api/v1/workspace/agent/interactions/${encodeURIComponent(input.interactionId)}`;
      if (input.policy === 'LEGACY') {
        await call(
          `${path}/wrapup`,
          json('POST', undefined, { disposition: input.disposition, commandId: input.commandId }),
        );
        return;
      }
      const note = wrapupNote(input.note);
      if (!note && !input.timedOut) throw new AgentApiError(400, 'VALIDATION_FAILED');
      await call(
        `${path}/wrapup-v1`,
        json('POST', undefined, {
          ...(input.dispositionId
            ? { dispositionId: input.dispositionId }
            : input.disposition
              ? { disposition: input.disposition }
              : {}),
          note: note ?? '',
          commandId: input.commandId,
          ...(input.timedOut ? { timedOut: true } : {}),
        }),
      );
    },
    /** AM3: the results this work may be saved with; null when the deployment has none (404) */
    async dispositionChoices(interactionId: string): Promise<DispositionChoices | null> {
      try {
        return parseDispositionChoices(
          await call(
            `/api/v1/workspace/agent/interactions/${encodeURIComponent(interactionId)}/dispositions`,
          ),
        );
      } catch (error) {
        if (error instanceof AgentApiError && error.status === 404) return null;
        throw error;
      }
    },
  };
}

export type AgentApi = ReturnType<typeof createAgentApi>;
