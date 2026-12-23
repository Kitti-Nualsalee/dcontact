/** The device of the signed-in Agent: Hub connection, SIP, audio and the calls it rang for (#1106). */
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  DeviceClient,
  type DeviceSnapshot,
  type SocketLike,
} from '@d-contact/device-protocol/client';
import {
  addRecord,
  CallTracker,
  type CallPeer,
  type CallRecord,
} from '@d-contact/device-protocol/call-log';
import type { AppSettings, CallAction } from '../shared/bridge';
import { applySpeaker, probeMicrophone, Ringtone } from '@d-contact/dphone-web/media';
import { SipJsTransport } from '@d-contact/dphone-web/sip-transport';

const bridge = window.dphone;

interface Parts {
  client: DeviceClient;
  sip: SipJsTransport;
  ringtone: Ringtone;
  element: HTMLAudioElement;
}

/** the main process quits two seconds after asking: giving the lease back may not use more than this */
const RELEASE_BUDGET_MS = 1_500;

function releaseWork(release: (() => Promise<void>) | undefined): Promise<void> {
  if (!release) return Promise.resolve();
  return Promise.race([
    release().catch(() => undefined),
    new Promise<void>((resolve) => setTimeout(resolve, RELEASE_BUDGET_MS)),
  ]);
}

export function useDevice(options: {
  hubUrl: string;
  deviceLabel: string;
  appVersion: string;
  settings: AppSettings;
  /** #1340: runs before the device stops on quit or sign-out (gives the work session lease back when idle) */
  beforeStop?: () => Promise<void>;
}) {
  const { hubUrl, deviceLabel, appVersion } = options;
  const { audioInput: input, audioOutput: output } = options.settings;
  const beforeStop = useRef(options.beforeStop);
  beforeStop.current = options.beforeStop;
  const audio = useRef({ input, output });
  const parts = useRef<Parts | undefined>(undefined);
  const [snapshot, setSnapshot] = useState<DeviceSnapshot>();
  const [peer, setPeer] = useState<CallPeer>();
  /** the call is one of the user's own Phone number, not customer work */
  const [phoneCall, setPhoneCall] = useState(false);
  // in memory only: caller numbers are never written to this computer
  const [log, setLog] = useState<CallRecord[]>([]);
  const [audioBlocked, setAudioBlocked] = useState(false);
  const [notice, setNotice] = useState<string>();
  const [generation, setGeneration] = useState(0);

  const create = useCallback(
    (deviceId: string | null) => {
      // the call audio plays from an element outside the DOM, so it exists before the first render
      const element = new Audio();
      element.autoplay = true;
      if (audio.current.output) void applySpeaker(element, audio.current.output);
      const ringtone = new Ringtone(audio.current.output);
      const tracker = new CallTracker();
      let caller: CallPeer | undefined;
      let device: DeviceClient | undefined = undefined;
      const sip = new SipJsTransport(
        element,
        {
          ringing: (from, kind) => {
            caller = from;
            setPeer(from);
            setPhoneCall(kind.phone);
            setNotice(undefined);
            device?.sipRinging();
          },
          declined: () => tracker.markDeclined(),
          established: () => device?.sipEstablished(),
          ended: () => device?.sipEnded(),
          lost: () => device?.sipLost(),
          audioBlocked: setAudioBlocked,
        },
        audio.current,
      );
      device = new DeviceClient({
        hubUrl,
        accessToken: async (request) =>
          (await bridge.accessToken(request?.force === true)) ?? undefined,
        deviceId: deviceId ?? undefined,
        onDeviceId: (id) => void bridge.setDeviceId(id),
        label: deviceLabel,
        appVersion,
        sip,
        microphone: probeMicrophone,
        // browser WebSocket has the SocketLike shape; its handler types are just narrower
        openSocket: (url) => new WebSocket(url) as unknown as SocketLike,
        onChange: (next) => {
          setSnapshot(next);
          const finished = tracker.observe(next.call, Date.now(), caller);
          if (finished) setLog((previous) => addRecord(previous, finished));
          if (next.call === 'RINGING') ringtone.start();
          else ringtone.stop();
          bridge.reportState({
            signedIn: true,
            online: next.connection === 'ONLINE',
            attached: next.attached,
            sip: next.sip,
            microphone: next.microphone,
            call: next.call,
            ...(caller?.outgoing ? { outgoing: true } : {}),
          });
        },
      });
      parts.current = { client: device, sip, ringtone, element };
      setSnapshot(device.snapshot());
      device.start();
      return () => {
        ringtone.stop();
        void device?.stop();
        element.srcObject = null;
      };
    },
    [hubUrl, deviceLabel, appVersion],
  );

  useEffect(() => {
    // the device id is kept per server and per user, so read it for whoever is signed in now
    let cleanup: (() => void) | undefined;
    let cancelled = false;
    void bridge
      .deviceId()
      .catch(() => null)
      .then((deviceId) => {
        if (!cancelled) cleanup = create(deviceId);
      });
    return () => {
      cancelled = true;
      cleanup?.();
    };
  }, [create, generation]);

  useEffect(() => {
    audio.current = { input, output };
    const device = parts.current;
    if (!device) return;
    void device.sip.setAudio({ input, output }).catch(() => undefined);
    void applySpeaker(device.element, output);
    device.ringtone.setOutput(output);
  }, [input, output]);

  const run = useCallback(async (action: CallAction | 'mute') => {
    const device = parts.current?.client;
    if (!device) return;
    setNotice(undefined);
    const result =
      action === 'accept'
        ? await device.answer()
        : action === 'decline'
          ? await device.decline()
          : action === 'hangup'
            ? await device.hangUp()
            : await device.toggleMute();
    if (!result.ok && result.reason) setNotice(result.reason);
  }, []);

  useEffect(
    () =>
      // the main process is quitting: release SIP and close the Hub socket before the window goes
      bridge.onShutdown(() => {
        // the line is released first and at once; giving the work lease back runs beside it within the quit budget
        void Promise.all([
          parts.current?.client.stop() ?? Promise.resolve(),
          releaseWork(beforeStop.current),
        ]).finally(() => bridge.shutdownDone());
      }),
    [],
  );

  useEffect(() => {
    const refresh = () => void parts.current?.client.refreshMicrophone();
    const offToken = bridge.onAccessToken((token) => parts.current?.client.tokenRefreshed(token));
    const offAction = bridge.onCallAction((action) => void run(action));
    navigator.mediaDevices?.addEventListener('devicechange', refresh);
    return () => {
      offToken();
      offAction();
      navigator.mediaDevices?.removeEventListener('devicechange', refresh);
    };
  }, [run]);

  const sendTone = (tone: string): boolean => {
    try {
      parts.current?.sip.sendDtmf(tone);
      return parts.current !== undefined;
    } catch {
      return false;
    }
  };

  const retry = () => {
    if (snapshot?.stopReason === 'REVOKED') {
      // a revoked id is refused forever: register as a new device
      void bridge.setDeviceId(null).finally(() => setGeneration((value) => value + 1));
      return;
    }
    parts.current?.client.start();
  };

  const signOut = async () => {
    await Promise.all([parts.current?.client.stop(), releaseWork(beforeStop.current)]);
    bridge.reportState({
      signedIn: false,
      online: false,
      attached: false,
      sip: 'UNREGISTERED',
      microphone: 'UNKNOWN',
      call: 'IDLE',
    });
    await bridge.logout();
  };

  return {
    snapshot,
    peer,
    phoneCall,
    log,
    audioBlocked,
    notice,
    run,
    sendTone,
    retry,
    signOut,
    playAudio: () => void parts.current?.sip.playAudio().catch(() => undefined),
    checkMicrophone: () => void parts.current?.client.refreshMicrophone(),
  };
}

export type Device = ReturnType<typeof useDevice>;
