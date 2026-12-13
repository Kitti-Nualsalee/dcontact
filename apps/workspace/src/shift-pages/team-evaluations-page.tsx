import { useMemo, useRef } from 'react';
import { TeamEvaluations, createQualityApi } from '@d-contact/agent-pages';
import type { ShiftPageProps } from './shift-pages.js';

/** #1185 U5.3: the team's call evaluations under the team button — the same page as the Console's */
export default function TeamEvaluationsPage({ apiBaseUrl, accessToken, viewer }: ShiftPageProps) {
  const token = useRef(accessToken);
  token.current = accessToken;
  const api = useMemo(
    () => createQualityApi({ baseUrl: apiBaseUrl, accessToken: () => token.current() }),
    [apiBaseUrl],
  );
  return <TeamEvaluations api={api} identityKey={viewer.identityKey} />;
}
