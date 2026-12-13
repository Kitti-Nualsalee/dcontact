import { useEffect, useMemo, useRef, useState } from 'react';
import { AgentHistory, createAgentHistoryApi } from '@d-contact/agent-pages';
import type { ShiftPageProps } from './shift-pages.js';

/**
 * #1184 U4.2: my history in the Workspace — the same page as the Console's, filters kept in memory;
 * `#/work/agent-history/<interaction>` (a case's timeline links here) opens that work
 */
export default function AgentHistoryPage({
  apiBaseUrl,
  accessToken,
  viewer,
  item,
}: ShiftPageProps) {
  const token = useRef(accessToken);
  token.current = accessToken;
  const api = useMemo(
    () => createAgentHistoryApi({ baseUrl: apiBaseUrl, accessToken: () => token.current() }),
    [apiBaseUrl],
  );
  // the page stays mounted while hidden: only a new item opens another work, leaving does not reset it
  const [opened, setOpened] = useState(item);
  useEffect(() => {
    if (item) setOpened(item);
  }, [item]);
  return (
    <AgentHistory
      key={opened ?? ''}
      api={api}
      identityKey={viewer.identityKey}
      syncUrl={false}
      initialInteraction={opened}
    />
  );
}
