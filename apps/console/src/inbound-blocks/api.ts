/**
 * #1327 (AM8): Console client of `/api/v1/inbound-blocks`, the numbers whose calls the tenant refuses.
 *
 * Tenant and actor come from the bearer token the gateway has verified. The API decides who may write on every
 * request; `canEdit` only says which controls to show.
 */

export type BlockKind = 'NUMBER' | 'PREFIX';
export type BlockEffect = 'BLOCK' | 'ALLOW';

export interface BlockRule {
  id: string;
  kind: BlockKind;
  /** E.164 with the plus; a prefix is its first digits */
  value: string;
  effect: BlockEffect;
  reason: string;
  expiresAt: string | null;
  createdAt: string;
  createdBy: string | null;
  /** calls this rule refused */
  hitCount: number;
  lastHitAt: string | null;
}

export interface BlockList {
  canEdit: boolean;
  limit: number;
  rules: BlockRule[];
}

export interface BlockRuleInput {
  kind: BlockKind;
  value: string;
  effect: BlockEffect;
  reason: string;
  expiresAt: string | null;
}

export class InboundBlocksApiError extends Error {
  constructor(
    readonly status: number,
    readonly code?: string,
    readonly field?: string,
  ) {
    super(`inbound blocks API failed with HTTP ${status}`);
    this.name = 'InboundBlocksApiError';
  }
}

export interface InboundBlocksApi {
  list(signal?: AbortSignal): Promise<BlockList>;
  add(input: BlockRuleInput): Promise<BlockList>;
  remove(ruleId: string): Promise<BlockList>;
}

export function createInboundBlocksApi(input: {
  baseUrl: string;
  accessToken(): string | undefined;
  fetch?: typeof globalThis.fetch;
}): InboundBlocksApi {
  const request = input.fetch ?? globalThis.fetch;
  const root = `${input.baseUrl.replace(/\/$/, '')}/api/v1/inbound-blocks`;
  const call = async (path: string, init: RequestInit = {}): Promise<BlockList> => {
    const token = input.accessToken();
    if (!token) throw new InboundBlocksApiError(401);
    let response: Response;
    try {
      response = await request(`${root}${path}`, {
        ...init,
        headers: {
          authorization: `Bearer ${token}`,
          ...(init.body ? { 'content-type': 'application/json' } : {}),
        },
      });
    } catch (error) {
      if (init.signal?.aborted) throw error;
      throw new InboundBlocksApiError(0);
    }
    if (!response.ok) {
      const body = (await response.json().catch(() => null)) as {
        error?: { code?: string; field?: string };
      } | null;
      throw new InboundBlocksApiError(response.status, body?.error?.code, body?.error?.field);
    }
    return (await response.json()) as BlockList;
  };
  return {
    list: (signal) => call('', { signal }),
    add: (rule) => call('', { method: 'POST', body: JSON.stringify(rule) }),
    remove: (ruleId) => call(`/${encodeURIComponent(ruleId)}`, { method: 'DELETE' }),
  };
}

/** how long a new rule lasts, in days; `null` = until someone removes it */
export const EXPIRY_CHOICES = [null, 1, 7, 30, 90] as const;

export function expiryOf(days: number | null, now = Date.now()): string | null {
  return days === null ? null : new Date(now + days * 86_400_000).toISOString();
}

/** the rules that match what was typed: the number (with spaces or a leading 0) or the reason */
export function filterRules(rules: readonly BlockRule[], query: string): BlockRule[] {
  const text = query.trim().toLowerCase();
  if (!text) return [...rules];
  const digits = text.replace(/[\s().-]/g, '');
  const national = /^0[0-9]+$/.test(digits) ? `+66${digits.slice(1)}` : digits;
  return rules.filter(
    (rule) =>
      (/^\+?[0-9]{2,}$/.test(national) && rule.value.includes(national)) ||
      rule.reason.toLowerCase().includes(text),
  );
}

/** a rule whose end has passed decides nothing; the API replaces it when the same number is added again */
export function hasEnded(rule: BlockRule, now = Date.now()): boolean {
  return rule.expiresAt !== null && Date.parse(rule.expiresAt) <= now;
}
