import { useMemo, useRef } from 'react';
import { WfmTimeOffPage } from '@d-contact/agent-pages/wfm';
import { createWfmApi } from '@d-contact/agent-pages/wfm/model';
import type { ShiftPageProps } from './shift-pages.js';

/** #1185 U5.4: the team's leave requests under the team button — the same page as the Console's; the API checks the role */
export default function TimeOffPage({ apiBaseUrl, accessToken, viewer }: ShiftPageProps) {
  const token = useRef(accessToken);
  token.current = accessToken;
  const api = useMemo(
    () => createWfmApi({ baseUrl: apiBaseUrl, accessToken: () => token.current() }),
    [apiBaseUrl],
  );
  return <WfmTimeOffPage key={viewer.identityKey} api={api} />;
}
