import { useMemo, useRef } from 'react';
import { WfmAdherencePage } from '@d-contact/agent-pages/wfm';
import { createWfmApi } from '@d-contact/agent-pages/wfm/model';
import type { ShiftPageProps } from './shift-pages.js';

/** #1185 U5.5: the team's adherence to the schedule under the team button — the same page as the Console's; the API checks the role */
export default function AdherencePage({ apiBaseUrl, accessToken, viewer }: ShiftPageProps) {
  const token = useRef(accessToken);
  token.current = accessToken;
  const api = useMemo(
    () => createWfmApi({ baseUrl: apiBaseUrl, accessToken: () => token.current() }),
    [apiBaseUrl],
  );
  return <WfmAdherencePage key={viewer.identityKey} api={api} />;
}
