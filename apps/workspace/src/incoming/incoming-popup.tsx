import { useEffect, useId, useLayoutEffect, useRef, useState, type FocusEvent } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { Button } from '@d-contact/ui-react';
import './incoming-popup.css';

export interface IncomingCall {
  id: string;
  caller: string;
  queue: string;
  /** what kind of call it is and how it is read out, when it is not a customer's */
  kind?: string;
  announcement?: string;
  pending?: boolean;
  error?: string;
  /** #1158 U3: the D-Phone device the call rings on (device-hub mode) */
  device?: string;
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
  onAcceptCall: () => Promise<void>;
  onAcceptChat: (id: string) => Promise<void>;
}

/** a click this soon after the card appeared or changed was meant for what was there before */
const SETTLE_MS = 400;

/**
 * Work waiting for the Agent, in the middle of the screen: one card at a time, the call first and then the chat that
 * expires soonest. It never takes focus or traps it and leaves the page usable around it, so a message being typed
 * cannot accept a call by accident and a conversation is not blocked (docs/ui-principles.md item 4).
 * Hiding a card only hides it here; the offer stays where it was.
 */
export function IncomingPopup({ call, chats, onAcceptCall, onAcceptChat }: IncomingPopupProps) {
  const { t } = useTranslation('workspace');
  const { t: td } = useTranslation('dphone');
  const labelId = useId();
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());
  const [accepting, setAccepting] = useState<string>();

  const ids = [...(call ? [call.id] : []), ...chats.map((chat) => chat.id)];
  const hide = (hiding: string[]) => setHidden((current) => new Set([...current, ...hiding]));
  // an offer that went away and comes back is new work, so it shows again
  const idKey = ids.join('|');
  useEffect(() => {
    const present = new Set(idKey.split('|'));
    setHidden((current) =>
      [...current].every((id) => present.has(id))
        ? current
        : new Set([...current].filter((id) => present.has(id))),
    );
  }, [idKey]);

  const shownCall = call && !hidden.has(call.id) ? call : undefined;
  const shownChats = chats
    .filter((chat) => !hidden.has(chat.id))
    .sort((a, b) => a.remaining - b.remaining);
  const chat = shownCall ? undefined : shownChats[0];
  const shownId = shownCall?.id ?? chat?.id;
  const waiting = (shownCall ? 1 : 0) + shownChats.length - 1;
  const busy = Boolean(shownId && (accepting === shownId || (shownCall && shownCall.pending)));

  const shownAt = useRef(0);
  const section = useRef<HTMLElement>(null);
  const focusWasHere = useRef(false);
  const focusCameFrom = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    shownAt.current = Date.now();
    // the focused button went away with its card: go to the next card, or back to where the Agent was
    if (!focusWasHere.current || document.activeElement !== document.body) return;
    if (shownId) {
      section.current?.querySelector('button')?.focus();
      return;
    }
    focusWasHere.current = false;
    if (focusCameFrom.current?.isConnected) focusCameFrom.current.focus();
  }, [shownId]);
  const onFocus = (event: FocusEvent<HTMLElement>) => {
    const from = event.relatedTarget;
    if (from instanceof HTMLElement && !event.currentTarget.contains(from))
      focusCameFrom.current = from;
    focusWasHere.current = true;
  };
  const onBlur = (event: FocusEvent<HTMLElement>) => {
    if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget))
      focusWasHere.current = false;
  };

  const accept = async () => {
    if (!shownId || busy) return;
    setAccepting(shownId);
    try {
      await (shownCall ? onAcceptCall() : onAcceptChat(shownId));
    } finally {
      setAccepting(undefined);
    }
  };
  const press = (action: () => void) => {
    if (Date.now() - shownAt.current >= SETTLE_MS) action();
  };

  // while a card shows, Alt+Shift+A takes that card (otherwise workspace-app takes the newest chat) and
  // Alt+Shift+H hides everything, also while typing or with a dialog open
  const shortcuts = useRef({ accept, hide: () => hide(ids) });
  shortcuts.current = { accept, hide: () => hide(ids) };
  const showing = shownId !== undefined;
  useEffect(() => {
    if (!showing) return;
    const onKey = (event: KeyboardEvent) => {
      if (!event.altKey || !event.shiftKey || event.ctrlKey || event.metaKey) return;
      if (event.code !== 'KeyA' && event.code !== 'KeyH') return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (event.repeat) return;
      if (event.code === 'KeyA') void shortcuts.current.accept();
      else shortcuts.current.hide();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [showing]);

  return createPortal(
    // the top layer keeps the popup usable while a dialog is open
    <div data-react-aria-top-layer="true">
      {/* always mounted so a new call is read out; the chat list already announces new chats */}
      <p className="aw-visually-hidden" aria-live="assertive">
        {shownCall
          ? (shownCall.announcement ??
            t('incomingPopup.announceCall', { caller: shownCall.caller, queue: shownCall.queue }))
          : ''}
      </p>
      {shownId ? (
        <section
          ref={section}
          className="aw-incoming"
          aria-label={t('incomingPopup.region')}
          onFocus={onFocus}
          onBlur={onBlur}
          onKeyDown={(event) => {
            if (event.key === 'Escape') hide(ids);
          }}
        >
          <article key={shownId} className="aw-incoming-card" aria-labelledby={labelId}>
            <div id={labelId} className="aw-incoming-heading">
              <p className="aw-incoming-kind">
                {chat
                  ? t('incomingPopup.chat', { channel: chat.channel })
                  : (shownCall?.kind ?? t('incomingPopup.call'))}
              </p>
              <strong className="aw-incoming-who">{shownCall?.caller ?? chat?.visitor}</strong>
            </div>
            {shownCall?.queue || chat?.queue ? (
              <p className="aw-incoming-meta">{shownCall?.queue ?? chat?.queue}</p>
            ) : null}
            {shownCall?.device ? (
              <p className="aw-incoming-meta aw-incoming-device">
                {t('incomingPopup.ringsOn', { device: shownCall.device })}
              </p>
            ) : null}
            {chat?.preview ? <p className="aw-incoming-preview">{chat.preview}</p> : null}
            {chat ? (
              <p className="aw-incoming-meta" role="timer">
                {t('incomingPopup.remaining', { seconds: Math.ceil(chat.remaining / 1000) })}
              </p>
            ) : null}
            {shownCall?.error ? (
              <p className="aw-incoming-error" role="alert">
                {shownCall.error}
              </p>
            ) : null}
            <div className="aw-incoming-actions">
              {waiting > 0 ? (
                <span className="aw-incoming-waiting">
                  {t('incomingPopup.waiting', { count: waiting })}
                </span>
              ) : null}
              <Button
                aria-keyshortcuts="Alt+Shift+H"
                aria-describedby={labelId}
                onPress={() => press(() => hide([shownId]))}
              >
                {t('incomingPopup.hide')}
              </Button>
              <Button
                variant="primary"
                isDisabled={busy}
                aria-keyshortcuts="Alt+Shift+A"
                aria-describedby={labelId}
                onPress={() => press(() => void accept())}
              >
                {shownCall ? td('accept') : t('chat.offer.accept')}
              </Button>
            </div>
          </article>
        </section>
      ) : null}
    </div>,
    document.body,
  );
}
