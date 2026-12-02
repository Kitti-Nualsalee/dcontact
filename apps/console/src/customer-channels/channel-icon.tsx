/**
 * #1095: a channel's icon — the uploaded image, or a tile in the type's identity colours until there is one
 *
 * the image needs the bearer token, so it is fetched as a blob and shown from an object URL (revoked on unmount);
 * until it arrives, or when it cannot be read, the tile stays so the row never changes size
 */
import { useEffect, useState } from 'react';
import { useTranslation } from '@d-contact/i18n/react';
import './customer-channels.css';

export type ChannelIdentity = 'webchat' | 'line';

export interface ChannelIconSource {
  hasIcon: boolean;
  /** reads the image; null when there is none */
  load(): Promise<Blob | null>;
  /** changes when the image does, so a new upload replaces the old one */
  version: string | null;
}

export function ChannelIcon({
  identity,
  markKey,
  size,
  source,
  preview,
}: {
  identity: ChannelIdentity;
  markKey: string;
  size: 24 | 32 | 48;
  source?: ChannelIconSource;
  /** an object URL of a file that has not been saved yet */
  preview?: string;
}) {
  const { t: translate } = useTranslation('customerChannels');
  const t = translate as unknown as (key: string) => string;
  const [url, setUrl] = useState<string>();
  const load = source?.hasIcon && !preview ? source.load : undefined;
  const version = source?.version;
  useEffect(() => {
    if (!load) return;
    let cancelled = false;
    let created: string | undefined;
    load()
      .then((blob) => {
        if (cancelled || !blob) return;
        created = URL.createObjectURL(blob);
        setUrl(created);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
      if (created) URL.revokeObjectURL(created);
      setUrl(undefined);
    };
    // the loader closes over stable inputs; the version decides when the image is read again
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [version, !!load]);
  const shown = preview ?? url;
  return shown ? (
    <img className="cc-icon" style={{ '--cc-icon': `${size}px` } as never} src={shown} alt="" />
  ) : (
    <span
      className="cc-icon cc-icon--mark"
      data-identity={identity}
      style={{ '--cc-icon': `${size}px` } as never}
      aria-hidden="true"
    >
      {t(markKey)}
    </span>
  );
}
