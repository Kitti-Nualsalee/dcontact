/**
 * #1095: the "Channel details" card shared by every channel type — the name and the icon
 *
 * the icon is part of the form draft: choosing a file only stages it, and the page uploads it after the fields are saved
 */
import { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from '@d-contact/i18n/react';
import { Button, FileTrigger, TextField } from '@d-contact/ui-react';
import { ChannelIcon, type ChannelIconSource, type ChannelIdentity } from './channel-icon.js';
import { NAME_MAX, afterRemove, checkIconFile, type IconDraft } from './model.js';

export function IdentityCard({
  identity,
  markKey,
  fieldId,
  canEdit,
  pending,
  displayName,
  nameError,
  onNameChange,
  icon,
  savedIcon,
  onIconChange,
  iconError,
  onIconError,
}: {
  identity: ChannelIdentity;
  markKey: string;
  /** id of the wrapper the page focuses on a failed save */
  fieldId: string;
  canEdit: boolean;
  pending: boolean;
  displayName: string;
  /** already translated */
  nameError?: string;
  onNameChange(value: string): void;
  icon: IconDraft;
  savedIcon: ChannelIconSource;
  onIconChange(next: IconDraft): void;
  /** already translated */
  iconError?: string;
  onIconError(messageKey: string | undefined, size?: number): void;
}) {
  const { t: translate } = useTranslation('customerChannels');
  const t = translate as unknown as (key: string, options?: Record<string, unknown>) => string;
  const headingId = useId();
  const hintId = useId();
  const errorId = useId();
  const buttons = useRef<HTMLDivElement>(null);
  const staged = icon.kind === 'staged' ? icon.file : undefined;
  // the object URL is made and revoked by the effect, so a render that React throws away leaks nothing
  const [preview, setPreview] = useState<string>();
  useEffect(() => {
    if (!staged) {
      setPreview(undefined);
      return;
    }
    const url = URL.createObjectURL(staged);
    setPreview(url);
    return () => URL.revokeObjectURL(url);
  }, [staged]);
  const [fileName, setFileName] = useState<string>();
  const showsImage = icon.kind === 'staged' || (icon.kind === 'keep' && savedIcon.hasIcon);
  // what the draft will do when saved stays visible next to an error; the how-to is for people who can edit
  const status = staged
    ? t('identity.iconStaged', { file: fileName ?? staged.name })
    : icon.kind === 'remove'
      ? t('identity.iconWillRemove')
      : canEdit
        ? t('identity.iconHint')
        : undefined;
  const describedBy =
    [status ? hintId : undefined, iconError ? errorId : undefined].filter(Boolean).join(' ') ||
    undefined;
  const source = icon.kind === 'remove' ? { ...savedIcon, hasIcon: false } : savedIcon;

  return (
    <section className="cc-identity" aria-labelledby={headingId}>
      <h2 id={headingId}>{t('identity.title')}</h2>
      <p className="cc-identity__sub">{t('identity.sub')}</p>
      <div id={fieldId}>
        <TextField
          label={t('identity.name')}
          value={displayName}
          onChange={onNameChange}
          isDisabled={!canEdit || pending}
          isInvalid={!!nameError}
          errorMessage={nameError}
          description={t('identity.nameHint', {
            count: [...displayName.trim()].length,
            limit: NAME_MAX,
          })}
          autoComplete="off"
        />
      </div>
      <div className="cc-identity__icon" role="group" aria-labelledby={`${headingId}-icon`}>
        <p id={`${headingId}-icon`} className="cc-identity__label">
          {t('identity.icon')} {canEdit ? <span>{t('identity.optional')}</span> : null}
        </p>
        <div className="cc-identity__row">
          <ChannelIcon
            identity={identity}
            markKey={markKey}
            size={48}
            source={source}
            preview={preview}
          />
          {canEdit ? (
            <div className="cc-identity__buttons" ref={buttons}>
              <FileTrigger
                acceptedFileTypes={['image/png', 'image/jpeg', 'image/webp']}
                onSelect={(files) => {
                  const file = files?.[0];
                  if (!file) return;
                  const check = checkIconFile(file);
                  if (!check.ok) {
                    onIconError(check.messageKey, check.size);
                    return;
                  }
                  onIconError(undefined);
                  setFileName(file.name);
                  onIconChange({ kind: 'staged', file });
                }}
              >
                <Button isDisabled={pending} aria-describedby={describedBy}>
                  {showsImage ? t('identity.iconChange') : t('identity.iconChoose')}
                </Button>
              </FileTrigger>
              {showsImage ? (
                <Button
                  variant="ghost"
                  isDisabled={pending}
                  aria-describedby={describedBy}
                  onPress={() => {
                    onIconError(undefined);
                    onIconChange(afterRemove(icon, savedIcon.hasIcon));
                    // this button is gone once the icon is removed: focus moves to the one that chooses a file
                    window.setTimeout(() => buttons.current?.querySelector('button')?.focus(), 0);
                  }}
                >
                  {t('identity.iconRemove')}
                </Button>
              ) : null}
            </div>
          ) : null}
        </div>
        {status ? (
          <p id={hintId} className="cc-identity__hint">
            {status}
          </p>
        ) : null}
        {iconError ? (
          <p id={errorId} className="cc-identity__hint" data-invalid="true" role="alert">
            {iconError}
          </p>
        ) : null}
      </div>
    </section>
  );
}
