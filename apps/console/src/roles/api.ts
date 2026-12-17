/** #1323: what each role may do, as the API enforces it */
export type CapabilityLevel = 'view' | 'use' | 'manage';
export type CapabilityScope = 'own' | 'team' | 'tenant';

export interface RoleView {
  id: string;
  kind: 'base' | 'addOn';
  /** active accounts; `null` when only the sign-in system knows */
  members: number | null;
}
export interface RoleCapability {
  id: string;
  group: string;
  roles: Partial<Record<string, { level: CapabilityLevel; scope: CapabilityScope }>>;
}
export interface RolesView {
  roles: RoleView[];
  capabilities: RoleCapability[];
}

export class RolesApiError extends Error {
  constructor(readonly status: number) {
    super(`roles API failed with HTTP ${status}`);
    this.name = 'RolesApiError';
  }
}

export type RolesApi = (signal?: AbortSignal) => Promise<RolesView>;

export function createRolesApi(input: {
  baseUrl: string;
  accessToken(): string | undefined;
  fetch?: typeof globalThis.fetch;
}): RolesApi {
  const request = input.fetch ?? globalThis.fetch;
  return async (signal) => {
    const token = input.accessToken();
    if (!token) throw new RolesApiError(401);
    let response: Response;
    try {
      response = await request(`${input.baseUrl.replace(/\/$/, '')}/api/v1/tenant/roles`, {
        headers: { authorization: `Bearer ${token}` },
        signal,
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new RolesApiError(0);
    }
    if (!response.ok) throw new RolesApiError(response.status);
    return (await response.json()) as RolesView;
  };
}

/** the rows in the order the API sent, under the heading of their group */
export function groupCapabilities(rows: readonly RoleCapability[]) {
  const groups: { id: string; rows: RoleCapability[] }[] = [];
  for (const row of rows) {
    const group = groups.find(({ id }) => id === row.group);
    if (group) group.rows.push(row);
    else groups.push({ id: row.group, rows: [row] });
  }
  return groups;
}
