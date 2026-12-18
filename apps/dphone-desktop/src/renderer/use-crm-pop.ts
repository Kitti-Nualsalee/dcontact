/**
 * #1340 (B1): asks the main process to open the CRM page of the Agent's call, once at each moment it may open (when the
 * call rings, when it is answered). The server decides everything else: whether the tenant has a page, which moment it
 * wants, what the privacy rules leave in the URL, and that nothing opens while an embedded CRM holds the Agent's work.
 *
 * The call is known two ways: from the work session this app holds (`interaction`), or, when Workspace holds it and this
 * app is only the Agent's audio device, from the work of the call that rings on this device. Only a page that could not
 * be opened for want of a customer identifier, or a failure, is told to the Agent.
 */
import { useEffect, useRef, useState } from 'react';
import type { CrmMoment } from '../shared/bridge';

export type CrmNotice = 'NO_IDENTIFIER' | 'FAILED';

const MAX_TRIED = 100;
const RETRY_MS = 2_000;
/** the work is normally there before the phone rings; a call that has none must not be polled for long */
const TRIES = 5;

/**
 * What to ask the server for: the call of the work session this app holds, else the call that rings on this device
 * (whose id the work of the call tells). Nothing while idle or when this phone is not the Agent's device.
 */
export function crmTarget(input: {
  interaction: { id: string; state: string } | null | undefined;
  call: 'IDLE' | 'RINGING' | 'ACTIVE';
  deviceEnabled: boolean;
}):
  | { source: 'lease'; interactionId: string; moment: CrmMoment }
  | { source: 'device'; moment: CrmMoment }
  | undefined {
  const { interaction, call, deviceEnabled } = input;
  const moment: CrmMoment | undefined =
    interaction?.state === 'ASSIGNED'
      ? 'RINGING'
      : interaction?.state === 'ACTIVE'
        ? 'ANSWERED'
        : undefined;
  if (interaction && moment) return { source: 'lease', interactionId: interaction.id, moment };
  if (!deviceEnabled || call === 'IDLE') return undefined;
  return { source: 'device', moment: call === 'RINGING' ? 'RINGING' : 'ANSWERED' };
}

export function useCrmPop(input: {
  interaction: { id: string; state: string } | null | undefined;
  call: 'IDLE' | 'RINGING' | 'ACTIVE';
  /** this phone is the Agent's device for customer work and the call is not a Phone call */
  deviceEnabled: boolean;
  enabled: boolean;
}): CrmNotice | undefined {
  const { interaction, call, deviceEnabled, enabled } = input;
  const tried = useRef(new Set<string>());
  const callNow = useRef(call);
  callNow.current = call;
  const [told, setTold] = useState<CrmNotice>();
  const id = interaction?.id;
  const state = interaction?.state;

  useEffect(() => {
    if (call === 'IDLE') setTold(undefined);
  }, [call]);

  useEffect(() => {
    if (!enabled) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const fire = (interactionId: string, moment: CrmMoment): boolean => {
      const key = `${interactionId}:${moment}`;
      if (tried.current.has(key)) return true;
      tried.current.add(key);
      if (tried.current.size > MAX_TRIED) {
        const oldest = tried.current.values().next().value;
        if (oldest !== undefined) tried.current.delete(oldest);
      }
      void window.dphone.crmOpen(interactionId, moment).then(
        (result) => {
          // a result still counts when the call moved on (ringing to answered); not after the call is over
          if (callNow.current === 'IDLE') return;
          if (result === 'NO_IDENTIFIER' || result === 'FAILED')
            // a later failure does not replace what the Agent was told about the missing number
            setTold((current) => (current === 'NO_IDENTIFIER' ? current : result));
        },
        () => {
          if (callNow.current !== 'IDLE') setTold((current) => current ?? 'FAILED');
        },
      );
      return true;
    };

    const target = crmTarget({
      interaction: id ? { id, state: state ?? '' } : undefined,
      call,
      deviceEnabled,
    });
    if (!target) return;
    if (target.source === 'lease') {
      fire(target.interactionId, target.moment);
      return () => {
        stopped = true;
      };
    }
    const { moment } = target;
    const read = async (tries: number) => {
      const work = await window.dphone.callWork().catch(() => null);
      if (stopped) return;
      if (work) fire(work.interactionId, moment);
      else if (tries > 1) timer = setTimeout(() => void read(tries - 1), RETRY_MS);
    };
    void read(TRIES);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [enabled, id, state, call, deviceEnabled]);
  return told;
}
