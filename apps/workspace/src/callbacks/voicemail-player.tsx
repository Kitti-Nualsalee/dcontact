/**
 * #1372 6c a message the caller left with a callback: a button that fetches it, then the browser's own player.
 * The file comes through the API with the Agent's session (no link to storage) and is dropped with the row.
 */
import { useEffect, useRef, useState } from 'react';
import { Button } from '@d-contact/ui-react';
import { useTranslation } from '@d-contact/i18n/react';
import { formatVoicemailLength } from './callback-model.js';

interface Props {
  durationSec: number;
  ready: boolean;
  /** whose message it is, for the label read out by a screen reader */
  name: string;
  load(): Promise<Blob>;
}

export function VoicemailPlayer({ durationSec, ready, name, load }: Props) {
  const { t } = useTranslation('workspace');
  const [state, setState] = useState<'idle' | 'loading' | 'failed'>('idle');
  const [url, setUrl] = useState<string | null>(null);
  const audio = useRef<HTMLAudioElement>(null);
  useEffect(() => () => void (url && URL.revokeObjectURL(url)), [url]);
  // the button the Agent pressed is replaced by the player: focus follows it, so the keyboard can pause or seek
  useEffect(() => {
    if (url) audio.current?.focus();
  }, [url]);
  const length = formatVoicemailLength(durationSec);

  if (url)
    return (
      <audio
        ref={audio}
        className="aw-callback-voicemail-audio"
        controls
        autoPlay
        src={url}
        aria-label={t('callback.voicemail.playerLabel', { name, length })}
      />
    );
  if (!ready)
    return <span className="aw-work-meta">{t('callback.voicemail.preparing', { length })}</span>;
  return (
    <span className="aw-callback-voicemail">
      <Button
        size="sm"
        variant="secondary"
        isPending={state === 'loading'}
        aria-label={
          state === 'loading'
            ? t('callback.voicemail.loading')
            : t('callback.voicemail.listenLabel', { name, length })
        }
        onPress={() => {
          if (state === 'loading') return;
          setState('loading');
          load().then(
            (blob) => {
              setUrl(URL.createObjectURL(blob));
              setState('idle');
            },
            () => setState('failed'),
          );
        }}
      >
        {state === 'loading'
          ? t('callback.voicemail.loading')
          : t('callback.voicemail.listen', { length })}
      </Button>
      <span className="aw-visually-hidden" role="status">
        {state === 'loading' ? t('callback.voicemail.loading') : ''}
      </span>
      {state === 'failed' ? (
        <span className="aw-work-meta" role="alert">
          {t('callback.voicemail.failed')}
        </span>
      ) : null}
    </span>
  );
}
