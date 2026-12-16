/** What the voice flow gathered from the customer of the call on this phone (#1248); in memory during the call only. */
import { useEffect, useRef, useState } from 'react';
import type { FlowDataItem } from '@d-contact/device-protocol/call-work';

const RETRY_MS = 2_000;
/** the work is normally there before the phone rings; a call that has none (a Phone call) must not poll for long */
const TRIES = 5;
const NONE: readonly FlowDataItem[] = [];

/** `number` = the caller as SIP shows it; `enabled` = this phone is selected for customer work */
export function useFlowData(
  call: 'IDLE' | 'RINGING' | 'ACTIVE',
  number: string,
  enabled: boolean,
): readonly FlowDataItem[] {
  const [items, setItems] = useState(NONE);
  /** the work of the call before: a snapshot that still has it says nothing about this call */
  const ended = useRef<string | undefined>(undefined);
  const current = useRef<string | undefined>(undefined);
  const inCall = call !== 'IDLE';
  // only the end of the call clears the answers: a Hub connection that drops during it must not
  useEffect(() => {
    if (!inCall) return;
    return () => {
      ended.current = current.current ?? ended.current;
      current.current = undefined;
      setItems(NONE);
    };
  }, [inCall]);
  useEffect(() => {
    if (!inCall || !enabled || current.current) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = async (tries: number) => {
      const work = await window.dphone.callWork(number).catch(() => null);
      if (stopped) return;
      if (work && work.interactionId !== ended.current) {
        current.current = work.interactionId;
        setItems(work.flowData);
      } else if (tries > 1) timer = setTimeout(() => void read(tries - 1), RETRY_MS);
    };
    void read(TRIES);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [inCall, number, enabled]);
  return items;
}
