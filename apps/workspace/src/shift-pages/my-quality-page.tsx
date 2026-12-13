import { useMemo, useRef } from 'react';
import { MyQuality, createQualityApi } from '@d-contact/agent-pages';
import type { ShiftPageProps } from './shift-pages.js';

/** #1184 U4.4: my quality scores in the Workspace — the same page as the Console's */
export default function MyQualityPage({ apiBaseUrl, accessToken, viewer }: ShiftPageProps) {
  const token = useRef(accessToken);
  token.current = accessToken;
  const api = useMemo(
    () => createQualityApi({ baseUrl: apiBaseUrl, accessToken: () => token.current() }),
    [apiBaseUrl],
  );
  return <MyQuality api={api} identityKey={viewer.identityKey} />;
}
