import { useEffect, useMemo, useRef, useState } from 'react';
import { TeamHistory, createTeamHistoryApi } from '@d-contact/agent-pages';
import type { ShiftPageProps } from './shift-pages.js';

/** #1185 U5.2: the team's work history under the team button — the same page as the Console's */
export default function TeamHistoryPage({ apiBaseUrl, accessToken, viewer, item }: ShiftPageProps) {
  const token = useRef(accessToken);
  token.current = accessToken;
  const api = useMemo(
    () => createTeamHistoryApi({ baseUrl: apiBaseUrl, accessToken: () => token.current() }),
    [apiBaseUrl],
  );
  // the page stays mounted while hidden: leaving does not reset it, but every arrival on
  // `#/work/agent-history/<interaction>` opens that work again, even the one opened before
  const [opened, setOpened] = useState({ item, visit: 0 });
  const previous = useRef(item);
  useEffect(() => {
    const arrived = item !== undefined && item !== previous.current;
    previous.current = item;
    if (arrived) setOpened((last) => ({ item, visit: last.visit + 1 }));
  }, [item]);
  return (
    <TeamHistory
      key={opened.visit}
      api={api}
      identityKey={viewer.identityKey}
      syncUrl={false}
      initialInteraction={opened.item}
    />
  );
}
