/**
 * #1340 (B1): asks the main process to open the CRM page of the Agent's call, once at each moment it may open (when the
 * call rings, when it is answered). The server decides everything else: whether the tenant has a page, which moment it
 * wants, what the privacy rules leave in the URL. Only a page that could not be opened for want of a customer
 * identifier, or a failure, is told to the Agent.
 */
import { useEffect, useRef, useState } from 'react';
import type { CrmMoment } from '../shared/bridge';

export type CrmNotice = 'NO_IDENTIFIER' | 'FAILED';

const MAX_TRIED = 100;

export function useCrmPop(
  interaction: { id: string; state: string } | null | undefined,
  enabled: boolean,
): { interactionId: string; notice: CrmNotice } | undefined {
  const tried = useRef(new Set<string>());
  const [told, setTold] = useState<{ interactionId: string; notice: CrmNotice }>();
  const id = interaction?.id;
  const state = interaction?.state;
  useEffect(() => {
    if (!enabled || !id) return;
    const moment: CrmMoment | undefined =
      state === 'ASSIGNED' ? 'RINGING' : state === 'ACTIVE' ? 'ANSWERED' : undefined;
    if (!moment) return;
    const key = `${id}:${moment}`;
    if (tried.current.has(key)) return;
    tried.current.add(key);
    if (tried.current.size > MAX_TRIED) {
      const oldest = tried.current.values().next().value;
      if (oldest !== undefined) tried.current.delete(oldest);
    }
    void window.dphone.crmOpen(id, moment).then(
      (result) => {
        if (result === 'NO_IDENTIFIER' || result === 'FAILED')
          setTold((current) =>
            // a later try that opens or says nothing does not erase what the Agent was told for this call
            current?.interactionId === id &&
            current.notice === 'NO_IDENTIFIER' &&
            result === 'FAILED'
              ? current
              : { interactionId: id, notice: result },
          );
      },
      () => setTold({ interactionId: id, notice: 'FAILED' }),
    );
  }, [enabled, id, state]);
  return told;
}
