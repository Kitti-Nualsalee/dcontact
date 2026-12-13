import { useMemo, useRef } from 'react';
import { OutboundPreviewPage } from '@d-contact/agent-pages/outbound';
import {
  createOutboundApi,
  createOutboundCustomerSearch,
} from '@d-contact/agent-pages/outbound/model';
import type { ShiftPageProps } from './shift-pages.js';

/** #1185 U5.6: the team's preview campaigns under the team button — the same page as the Console's */
export default function OutboundPreviewShiftPage({
  apiBaseUrl,
  accessToken,
  viewer,
}: ShiftPageProps) {
  const token = useRef(accessToken);
  token.current = accessToken;
  const [api, customers] = useMemo(() => {
    const options = { baseUrl: apiBaseUrl, accessToken: () => token.current() };
    return [createOutboundApi(options), createOutboundCustomerSearch(options)] as const;
  }, [apiBaseUrl]);
  return <OutboundPreviewPage key={viewer.identityKey} api={api} customers={customers} />;
}
