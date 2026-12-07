import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { Button } from '@d-contact/ui-react';
import './incoming-popup.css';

export interface IncomingCall {
  id: string;
  caller: string;
  queue: string;
  pending?: boolean;
  error?: string;
}

export interface IncomingChat {
  id: string;
  visitor: string;
  channel: string;
  queue: string | null;
  preview: string;
  /** milliseconds left to accept */
  remaining: number;
}

export interface IncomingPopupProps {
  call?: IncomingCall;
  chats: readonly IncomingChat[];
  onAcceptCall: () => void;
  onAcceptChat: (id: string) => Promise<void>;
}

/**
 * Work waiting for the Agent, in the middle of the screen. It never takes focus or traps it and leaves the page
 * usable around it, so a message being typed cannot accept a call by accident and a conversation is not blocked
 * (docs/ui-principles.md item 4). Hiding a card only hides it here; the offer stays where it was.
 */
export function IncomingPopup({ call, chats, onAcceptCall, onAcceptChat }: IncomingPopupProps) {
  const { t } = useTranslation('workspace');
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());
  const [accepting, setAccepting] = useState<string>();
  const hide = (ids: string[]) => setHidden((current) => new Set([...current, ...ids]));

  // an offer that went away and comes back is new work, so it shows again
  const ids = [...(call ? [call.id] : []), ...chats.map((chat) => chat.id)];
  const idKey = ids.join('|');
  useEffect(() => {
    const present = new Set(idKey.split('|'));
    setHidden((current) =>
      [...current].every((id) => present.has(id))
        ? current
        : new Set([...current].filter((id) => present.has(id))),
    );
  }, [idKey]);

  // Alt+Shift+A accepts the newest chat (workspace-app); a ringing call comes first
  const acceptCall = useRef(onAcceptCall);
  acceptCall.current = onAcceptCall;
  const callReady = Boolean(call && !hidden.has(call.id) && !call.pending);
  useEffect(() => {
    if (!callReady) return;
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (!event.altKey || !event.shiftKey || event.ctrlKey || event.metaKey) return;
      if (event.code !== 'KeyA' || event.repeat) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      acceptCall.current();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [callReady]);

  const shownCall = call && !hidden.has(call.id) ? call : undefined;
  const shownChats = chats.filter((chat) => !hidden.has(chat.id));
  if (!shownCall && shownChats.length === 0) return null;

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'Escape') hide(ids);
  };
  const acceptChat = async (id: string) => {
    setAccepting(id);
    try {
      await onAcceptChat(id);
    } finally {
      setAccepting(undefined);
    }
  };

  return createPortal(
    // the top layer keeps the popup usable while a dialog is open
    <section
      className="aw-incoming"
      aria-label={t('incomingPopup.region')}
      data-react-aria-top-layer="true"
      onKeyDown={onKeyDown}
    >
      {shownCall ? (
        <article className="aw-incoming-card">
          <p className="aw-incoming-kind" role="status">
            {t('incomingPopup.call')}
          </p>
          <strong className="aw-incoming-who">{shownCall.caller}</strong>
          <p className="aw-incoming-meta">{shownCall.queue}</p>
          {shownCall.error ? (
            <p className="aw-incoming-error" role="alert">
              {shownCall.error}
            </p>
          ) : null}
          <div className="aw-incoming-actions">
            <Button onPress={() => hide([shownCall.id])}>{t('incomingPopup.hide')}</Button>
            <Button
              variant="primary"
              isDisabled={shownCall.pending}
              aria-keyshortcuts="Alt+Shift+A"
              onPress={onAcceptCall}
            >
              {t('incomingPopup.acceptCall')}
            </Button>
          </div>
        </article>
      ) : null}
      {shownChats.map((chat) => {
        const seconds = Math.ceil(chat.remaining / 1000);
        return (
          // the chat list already announces a new chat to screen readers
          <article key={chat.id} className="aw-incoming-card">
            <p className="aw-incoming-kind">
              {t('incomingPopup.chat', { channel: chat.channel })}
              <span role="timer">{t('incomingPopup.remaining', { seconds })}</span>
            </p>
            <strong className="aw-incoming-who">{chat.visitor}</strong>
            {chat.queue ? <p className="aw-incoming-meta">{chat.queue}</p> : null}
            {chat.preview ? <p className="aw-incoming-preview">{chat.preview}</p> : null}
            <div className="aw-incoming-actions">
              <Button onPress={() => hide([chat.id])}>{t('incomingPopup.hide')}</Button>
              <Button
                variant="primary"
                isDisabled={accepting === chat.id}
                onPress={() => void acceptChat(chat.id)}
              >
                {t('incomingPopup.acceptChat')}
              </Button>
            </div>
          </article>
        );
      })}
    </section>,
    document.body,
  );
}
