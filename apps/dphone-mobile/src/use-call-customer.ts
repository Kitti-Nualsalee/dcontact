import { useEffect, useState } from 'react';
import { authorizedFetchFor } from './authorized-fetch';
import { createCustomerApi, type CallCustomer } from './customer-api';
import type { MobileSession } from './session';

/**
 * The Cus360 customer of the work item in hand (#1115), read once per work item while this phone holds the work.
 * Undefined while it loads, or when there is nothing to read; a result for an earlier work item is never returned.
 */
export function useCallCustomer(props: {
  apiUrl: string;
  session: MobileSession;
  interactionId: string | undefined;
  leaseId: string | undefined;
}): CallCustomer | undefined {
  const { apiUrl, session, interactionId, leaseId } = props;
  const [read, setRead] = useState<{ id: string; customer: CallCustomer }>();
  useEffect(() => {
    if (!interactionId || !leaseId) {
      // nothing in hand: the last customer is not kept in memory
      setRead(undefined);
      return;
    }
    let cancelled = false;
    const api = createCustomerApi({ apiUrl, authorizedFetch: authorizedFetchFor(session) });
    void api.customer(interactionId, leaseId).then((customer) => {
      if (!cancelled) setRead({ id: interactionId, customer });
    });
    return () => {
      cancelled = true;
    };
  }, [apiUrl, session, interactionId, leaseId]);
  return interactionId && read?.id === interactionId ? read.customer : undefined;
}
