import { useMemo, useRef } from 'react';
import { AgentHistory, createAgentHistoryApi } from '@d-contact/agent-pages';
import type { ShiftPageProps } from './shift-pages.js';

/** #1184 U4.2: my history in the Workspace — the same page as the Console's, filters kept in memory */
export default function AgentHistoryPage({ apiBaseUrl, accessToken, identityKey }: ShiftPageProps) {
  const token = useRef(accessToken);
  token.current = accessToken;
  const api = useMemo(
    () => createAgentHistoryApi({ baseUrl: apiBaseUrl, accessToken: () => token.current() }),
    [apiBaseUrl],
  );
  return <AgentHistory api={api} identityKey={identityKey} syncUrl={false} />;
}
