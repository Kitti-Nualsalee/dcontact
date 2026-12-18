import { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Button } from '@d-contact/ui-react';
import '@d-contact/ui/tokens.css';
import { catalog, readLanguage, type Language } from './catalog.js';
import { browser } from './chrome.js';
import { installBackgroundTimers } from '../background-timers/background-timers.js';
import type { HubConfig } from './hub-config.js';
import { HubPhone } from './hub-phone.js';
import { PhoneFrame, PhoneIcon } from './phone-frame.js';
import { attachPhoneRuntime, type PhoneStatus } from './runtime.js';
import './phone.css';

declare const __D_PHONE_WORKSPACE_ORIGIN__: string;
declare const __D_PHONE_HUB__: HubConfig | null;

function PhoneApp() {
  const [language, setLanguage] = useState<Language>(readLanguage);
  const text = catalog[language];
  const [status, setStatus] = useState<PhoneStatus>('waiting');
  const [microphone, setMicrophone] = useState<'needed' | 'pending' | 'ready' | 'failed'>('needed');
  const [workspaceTab, setWorkspaceTab] = useState<number>();
  const [audioBlocked, setAudioBlocked] = useState(false);
  const audio = useRef<HTMLAudioElement>(null);
  const micReady = useRef(false);

  useEffect(() => {
    const player = audio.current;
    if (!player) return;
    return attachPhoneRuntime({
      origin: __D_PHONE_WORKSPACE_ORIGIN__,
      audio: player,
      microphoneReady: () => micReady.current,
      onStatus: setStatus,
      onWorkspaceTab: setWorkspaceTab,
      onAudioBlocked: setAudioBlocked,
    });
  }, []);

  const allowMicrophone = async () => {
    setMicrophone('pending');
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      for (const track of stream.getTracks()) track.stop();
      micReady.current = true;
      setMicrophone('ready');
    } catch {
      setMicrophone('failed');
    }
  };

  const playCallAudio = async () => {
    try {
      await audio.current?.play();
      setAudioBlocked(false);
    } catch {
      setAudioBlocked(true);
    }
  };

  const focusWorkspace = async () => {
    if (workspaceTab === undefined) return;
    const tab = await browser.tabs.update(workspaceTab, { active: true }).catch(() => undefined);
    if (tab) await browser.windows.update(tab.windowId, { focused: true }).catch(() => undefined);
  };

  const { label, detail } = text.status[status];
  const micLabel = {
    needed: text.micNeeded,
    pending: text.micPending,
    ready: text.micReady,
    failed: text.micFailed,
  }[microphone];

  return (
    <PhoneFrame language={language} onLanguage={setLanguage} subtitle={text.subtitle}>
      <div className="dp-layout">
        <section
          className="dp-card dp-call"
          aria-labelledby="connection-title"
          data-status={status}
        >
          <span className="dp-glyph">
            <PhoneIcon />
          </span>
          <div role="status">
            <h2 id="connection-title" className="dp-section-label">
              {text.connection}
            </h2>
            <p className="dp-state">
              <span className="dp-dot" aria-hidden="true" />
              {label}
            </p>
            <p className="dp-detail">{detail}</p>
          </div>
          {workspaceTab !== undefined && (
            <Button variant="primary" onPress={() => void focusWorkspace()}>
              {text.workspace}
            </Button>
          )}
        </section>
        <div className="dp-setup">
          <section className="dp-card dp-audio" aria-labelledby="audio-title">
            <h2 id="audio-title">{text.audio}</h2>
            <p className="dp-detail" role="status">
              {micLabel}
            </p>
            {microphone !== 'ready' && status !== 'duplicate' && (
              <Button
                variant="primary"
                isDisabled={microphone === 'pending'}
                onPress={() => void allowMicrophone()}
              >
                {microphone === 'failed' ? text.retryMic : text.enableMic}
              </Button>
            )}
            {audioBlocked && (
              <>
                <p className="dp-detail" role="alert">
                  {text.audioBlocked}
                </p>
                <Button variant="primary" onPress={() => void playCallAudio()}>
                  {text.enableAudio}
                </Button>
              </>
            )}
          </section>
          <section className="dp-card" aria-labelledby="setup-title">
            <h2 id="setup-title">{text.instructions}</h2>
            <ol className="dp-steps">
              <li>{text.firstStep}</li>
              <li>{text.secondStep}</li>
              <li>{text.thirdStep}</li>
            </ol>
          </section>
        </div>
      </div>
      <audio ref={audio} autoPlay />
    </PhoneFrame>
  );
}

installBackgroundTimers(
  () =>
    new Worker(new URL('../background-timers/timer-worker.ts', import.meta.url), {
      type: 'module',
    }),
);
// Chrome drops tabs it thinks nobody needs to save memory; this one waits for calls
void browser.tabs
  .getCurrent()
  .then((tab) => (tab?.id ? browser.tabs.update(tab.id, { autoDiscardable: false }) : undefined))
  .catch(() => undefined);

createRoot(document.getElementById('root')!).render(
  __D_PHONE_HUB__ ? <HubPhone config={__D_PHONE_HUB__} /> : <PhoneApp />,
);
