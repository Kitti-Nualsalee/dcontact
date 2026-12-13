import { useMemo, useRef } from 'react';
import { TeamRecordings, createTeamRecordingsApi } from '@d-contact/agent-pages';
import type { ShiftPageProps } from './shift-pages.js';

/** #1185 U5.1: the team's recordings under the team button — the same page as the Console's; the API checks the role */
export default function TeamRecordingsPage({
  apiBaseUrl,
  accessToken,
  viewer,
  active,
}: ShiftPageProps) {
  const token = useRef(accessToken);
  token.current = accessToken;
  const api = useMemo(
    () => createTeamRecordingsApi({ baseUrl: apiBaseUrl, accessToken: () => token.current() }),
    [apiBaseUrl],
  );
  return <TeamRecordings api={api} identityKey={viewer.identityKey} active={active} />;
}
