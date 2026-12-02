/**
 * #1054, #1095: Customer channels › one LINE Official Account (create when `id` is null, edit otherwise)
 *
 * - `ADMIN` edits; `SUPERVISOR` sees the same page read-only (the API says which with `canEdit`)
 * - the switch is part of the form and saved with the other fields, so there is one primary button
 * - a stored channel secret / access token is never shown: only "Saved (…abcd)" and a way to replace it
 * - real permission is at the API on every request — `canEdit` here only decides what to draw
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslation } from '@d-contact/i18n/react';
import {
  Button,
  Dialog,
  Select,
  StatusChip,
  Switch,
  TextField,
  toastQueue,
} from '@d-contact/ui-react';
import { useShellTokens } from '../shell/tokens.js';
import { BackButton } from '../customer-channels/back-button.js';
import { ChannelIcon } from '../customer-channels/channel-icon.js';
import { ChannelApiError } from '../customer-channels/http.js';
import { IdentityCard } from '../customer-channels/identity-card.js';
import {
  KEEP_ICON,
  NAME_MAX,
  iconServerError,
  iconSizeKb,
  type IconDraft,
} from '../customer-channels/model.js';
import type { LineApi, LineChannel, LineSettings } from './api.js';
import {
  DEFAULT_IDLE_MINUTES,
  FIELD_ORDER,
  IDLE_MINUTES_RANGE,
  MAX_AUTO_REPLY,
  draftFrom,
  enableRequirements,
  fieldsDirty,
  hintText,
  isDirty,
  saveInput,
  serverFieldError,
  validateDraft,
  webhookUrl,
  type FieldErrors,
  type FieldKey,
  type LineDraft,
} from './model.js';
import '../customer-channels/customer-channels.css';
import './line-settings.css';

/** the create page has no channel yet: it reads the list only for the queues and `canEdit` */
type View = Omit<LineSettings, 'channel'> & { channel: LineChannel | null };

type Loaded =
  { phase: 'loading' } | { phase: 'ready'; settings: View } | { phase: 'failed'; status: number };

type SaveFailure =
  | 'network'
  | 'conflict'
  | 'forbidden'
  | 'lineUnavailable'
  | 'secretStore'
  | 'rejected'
  | 'iconPartial'
  | 'limit';

const COPIED_MS = 2000;
const NO_CREDENTIALS = { hasChannelSecret: false, hasAccessToken: false };

/** moves focus to the first control inside a field wrapper after React has drawn the new state */
function focusField(key: FieldKey) {
  window.setTimeout(() => {
    document
      .getElementById(`lc-field-${key}`)
      ?.querySelector<HTMLElement>('button:not([disabled]), input, textarea')
      ?.focus();
  }, 0);
}

export function LineSettingsPage({
  api,
  apiBaseUrl,
  id,
  onSaved,
  onBack,
  onNotAllowed,
  onSignIn,
}: {
  api: LineApi;
  /** the channel to edit; null opens the create form */
  id: string | null;
  /** after the first save creates the channel, so the address can name it */
  onSaved(id: string): void;
  onBack(): void;
  /** the create form was opened by someone who cannot add channels */
  onNotAllowed(): void;
  /** base URL the Console reaches the API with; LINE must call the origin the API is served from */
  apiBaseUrl: string;
  onSignIn?: () => void;
}) {
  const { t: translate } = useTranslation('lineChannel');
  const t = translate as unknown as (key: string, options?: Record<string, unknown>) => string;
  const { t: translateChannels } = useTranslation('customerChannels');
  const tc = translateChannels as unknown as (
    key: string,
    options?: Record<string, unknown>,
  ) => string;
  const { locale } = useLocale();
  const ready = useShellTokens();
  const headingId = useId();
  const [loaded, setLoaded] = useState<Loaded>({ phase: 'loading' });
  const [draft, setDraft] = useState<LineDraft>();
  const [errors, setErrors] = useState<FieldErrors>({});
  const [failure, setFailure] = useState<SaveFailure>();
  const [pending, setPending] = useState(false);
  const [copied, setCopied] = useState(false);
  const [attempted, setAttempted] = useState(false);
  const [channelId, setChannelId] = useState(id);
  const [iconError, setIconError] = useState<{ key: string; size?: number }>();
  const [leaving, setLeaving] = useState(false);
  // made once per create form: a create retried after its answer was lost finds the channel it made
  const [createId] = useState(() => crypto.randomUUID());
  const heading = useRef<HTMLHeadingElement>(null);
  const copiedTimer = useRef<number | undefined>(undefined);
  // focus waits until the form is enabled again: a field that is disabled while saving cannot take focus
  const [focusRequest, setFocusRequest] = useState<FieldKey>();

  const load = useCallback(async () => {
    setLoaded({ phase: 'loading' });
    try {
      const settings: View = channelId
        ? await api.get(channelId)
        : { ...(await api.list()), channel: null, lastSaved: null };
      setLoaded({ phase: 'ready', settings });
      setDraft(draftFrom(settings.channel));
    } catch (error) {
      setLoaded({ phase: 'failed', status: error instanceof ChannelApiError ? error.status : 500 });
    }
    // the id is read once: after a create the page keeps what it has instead of loading again
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api]);
  useEffect(() => {
    void load();
  }, [load]);
  useEffect(() => () => window.clearTimeout(copiedTimer.current), []);
  useEffect(() => {
    if (!focusRequest || pending) return;
    focusField(focusRequest);
    setFocusRequest(undefined);
  }, [focusRequest, pending]);

  const loadedReady = loaded.phase === 'ready';
  const mayNotCreate = loaded.phase === 'ready' && !channelId && !loaded.settings.canEdit;
  useEffect(() => {
    if (mayNotCreate) onNotAllowed();
    else if (loadedReady) heading.current?.focus();
    // runs once when the page first shows
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loadedReady]);

  const settings = loaded.phase === 'ready' ? loaded.settings : undefined;
  const base = useMemo(() => (settings ? draftFrom(settings.channel) : undefined), [settings]);
  const dirty = !!draft && !!base && isDirty(draft, base);
  // a page with unsaved edits asks before the tab closes or the Console router leaves (it re-dispatches this event)
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  if (!ready || loaded.phase === 'loading' || (loaded.phase === 'ready' && !draft)) {
    return (
      <main className="lc" aria-busy="true">
        <p role="status" className="lc__sr">
          {t('loading')}
        </p>
        <div className="lc__skeleton" aria-hidden="true">
          <span className="lc__skeleton-line lc__skeleton-line--title" />
          <span className="lc__skeleton-block" />
          <span className="lc__skeleton-block" />
        </div>
      </main>
    );
  }

  if (loaded.phase === 'failed') {
    const { status } = loaded;
    const back = <BackButton label={tc('detail.back')} onPress={onBack} />;
    if (status === 404 || status === 403) {
      const key = status === 404 ? (channelId ? 'notFound' : 'locked') : 'forbidden';
      return (
        <main className="lc" aria-labelledby={headingId}>
          {back}
          <h1 id={headingId} className="lc__title">
            {t('title')}
          </h1>
          <section className="lc__card lc__card--notice" role="status">
            {key === 'notFound' ? (
              <p>{tc('detail.notFound')}</p>
            ) : (
              <>
                <h2>{t(`${key}.title`)}</h2>
                <p>{t(`${key}.body`)}</p>
              </>
            )}
          </section>
        </main>
      );
    }
    return (
      <main className="lc" aria-labelledby={headingId}>
        {back}
        <h1 id={headingId} className="lc__title">
          {t('title')}
        </h1>
        <div className="lc__banner lc__banner--critical" role="alert">
          <p>{status === 401 ? t('unauthorized') : t('loadFailed')}</p>
          {status === 401 && onSignIn ? (
            <Button size="sm" onPress={onSignIn}>
              {t('signIn')}
            </Button>
          ) : null}
          <Button size="sm" onPress={() => void load()}>
            {t('retryLoad')}
          </Button>
        </div>
      </main>
    );
  }

  if (!settings || !draft || !base) return null;
  const { channel, queues, canEdit } = settings;
  const first = channel === null;
  const disabled = !canEdit || pending;
  const requirements = enableRequirements(draft, channel ?? NO_CREDENTIALS);
  const missing =
    Number(!requirements.queue) + Number(!requirements.secret) + Number(!requirements.token);
  const statusKey = channel?.enabled ? 'enabled' : 'disabled';
  const statusTone = channel?.enabled ? 'success' : 'neutral';
  const url = webhookUrl(channel?.webhookPath ?? null, apiBaseUrl, window.location.origin);
  const savedIcon = {
    hasIcon: channel?.hasIcon ?? false,
    version: channel?.iconUpdatedAt ?? null,
    load: () => (channel ? api.icon(channel.id, channel.iconUpdatedAt) : Promise.resolve(null)),
  };
  const nameShown = channel?.displayName ?? '';
  const queueOptions = queues.map((queue) => ({
    id: queue.id,
    label: queue.teamName ? `${queue.name} · ${queue.teamName}` : queue.name,
  }));
  // a saved queue that is no longer in the list must stay visible so the form does not silently change it
  const selectedQueue =
    draft.queueId && !queueOptions.some((option) => option.id === draft.queueId)
      ? [...queueOptions, { id: draft.queueId, label: draft.queueId }]
      : queueOptions;

  const update = (change: Partial<LineDraft>, clear: FieldKey[] = []) => {
    setDraft({ ...draft, ...change });
    setFailure(undefined);
    if (clear.length)
      setErrors((current) => {
        const next = { ...current };
        for (const key of clear) delete next[key];
        return next;
      });
  };

  const failFields = (next: FieldErrors) => {
    setErrors(next);
    const target = FIELD_ORDER.find((key) => next[key]);
    if (target) setFocusRequest(target);
  };

  const leave = () => {
    if (dirty) setLeaving(true);
    else onBack();
  };

  /** the icon goes after the fields: it needs the channel's id, and a failed upload must not undo the save */
  const sendIcon = async (target: string, icon: IconDraft) => {
    if (icon.kind === 'staged') return api.putIcon(target, icon.file);
    return api.deleteIcon(target);
  };

  const save = async () => {
    // one save at a time; a create sent twice carries the same id, so the server makes one channel
    if (pending) return;
    setAttempted(true);
    setFailure(undefined);
    setIconError(undefined);
    const found = validateDraft(draft, channel ?? NO_CREDENTIALS);
    if (Object.keys(found).length) {
      failFields(found);
      return;
    }
    setErrors({});
    setPending(true);
    try {
      const fields = saveInput(draft);
      const created = !channel;
      // an icon alone changes nothing in the fields: it goes straight to its own call
      const iconOnly = !!channel && draft.icon.kind !== 'keep' && !fieldsDirty(draft, base);
      let saved: LineSettings = iconOnly
        ? { ...settings, channel }
        : channel
          ? await api.save(channel.id, { ...fields, expectedRevision: channel.revision })
          : await api.create({ ...fields, id: createId });
      let nextIcon: IconDraft = KEEP_ICON;
      let iconFailed = false;
      if (draft.icon.kind !== 'keep') {
        try {
          saved = await sendIcon(saved.channel.id, draft.icon);
        } catch (iconFailure) {
          iconFailed = true;
          // with nothing else saved, a channel that is gone or forbidden is the save's own failure
          if (
            iconOnly &&
            iconFailure instanceof ChannelApiError &&
            (iconFailure.status === 403 || iconFailure.status === 404)
          )
            throw iconFailure;
          const rejected =
            iconFailure instanceof ChannelApiError
              ? iconServerError(iconFailure.status, iconFailure.code)
              : undefined;
          if (rejected) setIconError({ key: rejected, size: iconSizeKb(draft.icon) });
          else {
            nextIcon = draft.icon;
            setFailure(iconOnly ? 'network' : 'iconPartial');
          }
        }
      }
      setChannelId(saved.channel.id);
      setLoaded({ phase: 'ready', settings: saved });
      setDraft({ ...draftFrom(saved.channel), icon: nextIcon });
      setAttempted(false);
      // an icon-only save that failed saved nothing: no success toast
      if (!(iconOnly && iconFailed))
        toastQueue.add(
          {
            title: tc(created ? 'detail.created' : 'detail.saved', {
              name: saved.channel.displayName,
            }),
            tone: 'success',
          },
          { timeout: 4000 },
        );
      if (created) {
        onSaved(saved.channel.id);
        heading.current?.focus();
      }
    } catch (error) {
      if (!(error instanceof ChannelApiError)) {
        setFailure('network');
      } else if (error.code === 'REVISION_CONFLICT') {
        // keep what the person typed; only the revision moves on so the next save is against the latest
        setFailure('conflict');
        try {
          if (channelId) setLoaded({ phase: 'ready', settings: await api.get(channelId) });
        } catch {
          // the banner already tells the person to reload
        }
      } else if (error.status === 404) {
        setLoaded({ phase: 'failed', status: 404 });
      } else if (error.status === 403) {
        setFailure('forbidden');
      } else if (error.code === 'CHANNEL_LIMIT_REACHED') {
        setFailure('limit');
      } else if (error.code === 'DUPLICATE_LINE_CHANNEL') {
        // the same Channel ID, or the same LINE bot behind another token: each belongs under its own field
        if (error.field === 'accessToken') failFields({ accessToken: 'errors.tokenDuplicate' });
        else failFields({ lineChannelId: 'errors.channelIdDuplicate' });
      } else if (error.code === 'LINE_TOKEN_REJECTED') {
        // LINE did not accept the token: the message belongs under that field and the new token stays typed
        failFields({ accessToken: 'errors.tokenRejected' });
      } else if (error.code === 'LINE_UNAVAILABLE') {
        setFailure('lineUnavailable');
      } else if (error.code === 'SECRET_STORE_UNAVAILABLE') {
        setFailure('secretStore');
      } else if (error.code === 'VALIDATION_FAILED') {
        const mapped = serverFieldError(error, draft);
        if (mapped) failFields({ [mapped.field]: mapped.messageKey });
        else setFailure('rejected');
      } else {
        setFailure('network');
      }
    } finally {
      setPending(false);
    }
  };

  /** the upload alone: the fields are already saved, so nothing else is sent again */
  const retryIcon = async () => {
    if (!channel || draft.icon.kind === 'keep') return;
    setPending(true);
    setFailure(undefined);
    try {
      const next = await sendIcon(channel.id, draft.icon);
      setLoaded({ phase: 'ready', settings: next });
      setDraft({ ...draft, icon: KEEP_ICON });
    } catch (error) {
      const rejected =
        error instanceof ChannelApiError ? iconServerError(error.status, error.code) : undefined;
      if (rejected) {
        setIconError({ key: rejected, size: iconSizeKb(draft.icon) });
        setDraft({ ...draft, icon: KEEP_ICON });
      } else setFailure('iconPartial');
    } finally {
      setPending(false);
    }
  };

  const copy = () => {
    if (!url) return;
    void navigator.clipboard
      ?.writeText(url)
      .then(() => {
        setCopied(true);
        window.clearTimeout(copiedTimer.current);
        copiedTimer.current = window.setTimeout(() => setCopied(false), COPIED_MS);
      })
      .catch(() => undefined);
  };

  const error = (key: FieldKey) =>
    errors[key]
      ? errors[key]!.startsWith('identity.')
        ? tc(errors[key]!, { limit: NAME_MAX })
        : t(errors[key]!, { ...IDLE_MINUTES_RANGE, limit: MAX_AUTO_REPLY })
      : undefined;

  /** a stored value shows as a hint with a "replace" button; an empty one (or a replacement) is a password field */
  const secretField = (input: {
    key: 'channelSecret' | 'accessToken';
    stored: boolean;
    hint: string | null;
    replacing: boolean;
    replaceKey: 'replaceSecret' | 'replaceToken';
    label: string;
    hintText: string;
    placeholder: string;
  }) => {
    const showInput = !input.stored || input.replacing;
    return (
      <div id={`lc-field-${input.key}`}>
        {showInput ? (
          <>
            <TextField
              type="password"
              label={input.label}
              value={draft[input.key]}
              onChange={(value) => update({ [input.key]: value }, [input.key])}
              isDisabled={disabled}
              isInvalid={!!errors[input.key]}
              description={input.hintText}
              errorMessage={error(input.key)}
              placeholder={input.placeholder}
              autoComplete="off"
              spellCheck="false"
            />
            {input.stored && canEdit ? (
              <Button
                size="sm"
                variant="ghost"
                isDisabled={pending}
                onPress={() => {
                  update({ [input.key]: '', [input.replaceKey]: false } as Partial<LineDraft>, [
                    input.key,
                  ]);
                  // the button goes away: keep the keyboard on this field, at its "Replace" button
                  focusField(input.key);
                }}
              >
                {t('secret.keep')}
              </Button>
            ) : null}
          </>
        ) : (
          <div className="lc__stored" role="group" aria-label={input.label}>
            <p className="lc__stored-label">{input.label}</p>
            <p className="lc__stored-value">
              {input.hint
                ? t('secret.saved', { hint: hintText(input.hint) })
                : t('secret.savedNoHint')}
            </p>
            {canEdit ? (
              <Button
                size="sm"
                isDisabled={pending}
                aria-label={t('secret.replaceLabel', { name: input.label })}
                onPress={() => {
                  update({ [input.replaceKey]: true });
                  focusField(input.key);
                }}
              >
                {t('secret.replace')}
              </Button>
            ) : null}
          </div>
        )}
      </div>
    );
  };

  const verified =
    channel?.credentialsVerifiedAt && channel.botName
      ? t('connection.verified', {
          bot: channel.botName,
          when: new Date(channel.credentialsVerifiedAt).toLocaleString(locale),
        })
      : channel?.hasAccessToken
        ? t('connection.notVerified')
        : t('connection.none');

  const failureText: Record<SaveFailure, string> = {
    network: t('saveFailed'),
    conflict: t('conflict'),
    forbidden: t('readOnly'),
    lineUnavailable: t('lineUnavailable'),
    secretStore: t('secretStoreUnavailable'),
    rejected: t('errors.rejected'),
    iconPartial: tc('identity.iconPartial'),
    limit: tc('detail.limitReached'),
  };

  return (
    <main className="lc" aria-labelledby={headingId}>
      <header className="cc-detail-head">
        <BackButton label={tc('detail.back')} isDisabled={pending} onPress={leave} />
        <h1 id={headingId} ref={heading} tabIndex={-1} className="cc-detail-head__title">
          {channel ? (
            <>
              <ChannelIcon identity="line" markKey="types.line.mark" size={24} source={savedIcon} />
              {nameShown}
              <span className="cc-detail-head__type">{tc('types.line.label')}</span>
              <StatusChip status={statusTone}>{t(`status.${statusKey}`)}</StatusChip>
            </>
          ) : (
            tc('detail.newTitle', { type: tc('types.line.label') })
          )}
        </h1>
        <p className="lc__lead">{t('description')}</p>
      </header>

      {!canEdit ? (
        <p className="lc__banner" role="status">
          {t('readOnly')}
        </p>
      ) : null}
      {first && canEdit ? (
        <p className="lc__banner" role="status">
          {t('firstTime', { minutes: DEFAULT_IDLE_MINUTES })}
        </p>
      ) : null}
      {failure ? (
        <div
          className={`lc__banner ${failure === 'iconPartial' ? 'cc__banner--attention' : 'lc__banner--critical'}`}
          role="alert"
        >
          <p>{failureText[failure]}</p>
          {failure === 'iconPartial' ? (
            <Button size="sm" isDisabled={pending} onPress={() => void retryIcon()}>
              {tc('identity.iconRetry')}
            </Button>
          ) : null}
          {failure === 'network' || failure === 'lineUnavailable' ? (
            <Button size="sm" isDisabled={pending} onPress={() => void save()}>
              {t('retrySave')}
            </Button>
          ) : null}
          {failure === 'conflict' ? (
            <Button
              size="sm"
              onPress={() => {
                setDraft(draftFrom(channel));
                setErrors({});
                setIconError(undefined);
                setFailure(undefined);
              }}
            >
              {t('conflictUseLatest')}
            </Button>
          ) : null}
        </div>
      ) : null}

      <div className="lc__grid">
        <div className="lc__main">
          <IdentityCard
            identity="line"
            markKey="types.line.mark"
            fieldId="lc-field-displayName"
            canEdit={canEdit}
            pending={pending}
            displayName={draft.displayName}
            nameError={error('displayName')}
            onNameChange={(value) => update({ displayName: value }, ['displayName'])}
            icon={draft.icon}
            savedIcon={savedIcon}
            onIconChange={(icon) => setDraft({ ...draft, icon })}
            iconError={iconError ? tc(iconError.key, { size: iconError.size }) : undefined}
            onIconError={(key, size) => setIconError(key ? { key, size } : undefined)}
          />

          <section className="lc__card" aria-labelledby={`${headingId}-routing`}>
            <h2 id={`${headingId}-routing`}>{t('routing.title')}</h2>
            <p className="lc__sub">{t('routing.sub')}</p>
            <div className="lc__stack">
              <div id="lc-field-queue">
                <Select
                  label={t('routing.queue')}
                  placeholder={t('routing.queuePlaceholder')}
                  selectedKey={draft.queueId}
                  onSelectionChange={(key) =>
                    update({ queueId: key === null ? null : String(key) }, ['queue'])
                  }
                  options={selectedQueue}
                  isDisabled={disabled}
                  isInvalid={!!errors.queue}
                  description={t('routing.queueHint')}
                  errorMessage={error('queue')}
                />
              </div>
              <div id="lc-field-idle">
                <TextField
                  type="number"
                  inputMode="numeric"
                  label={t('routing.idle')}
                  value={draft.idleMinutes}
                  onChange={(value) => update({ idleMinutes: value }, ['idle'])}
                  isDisabled={disabled}
                  isInvalid={!!errors.idle}
                  description={t('routing.idleHint', IDLE_MINUTES_RANGE)}
                  errorMessage={error('idle')}
                />
              </div>
            </div>
          </section>

          <section className="lc__card" aria-labelledby={`${headingId}-connection`}>
            <h2 id={`${headingId}-connection`}>{t('connection.title')}</h2>
            <p className="lc__sub">{t('connection.sub')}</p>
            <div className="lc__stack">
              <div id="lc-field-lineChannelId">
                <TextField
                  inputMode="numeric"
                  label={t('connection.channelId')}
                  value={draft.lineChannelId}
                  onChange={(value) => update({ lineChannelId: value }, ['lineChannelId'])}
                  isDisabled={disabled}
                  isInvalid={!!errors.lineChannelId}
                  description={t('connection.channelIdHint')}
                  errorMessage={error('lineChannelId')}
                  autoComplete="off"
                />
              </div>
              {secretField({
                key: 'channelSecret',
                stored: channel?.hasChannelSecret ?? false,
                hint: channel?.channelSecretHint ?? null,
                replacing: draft.replaceSecret,
                replaceKey: 'replaceSecret',
                label: t('connection.secret'),
                hintText: t('connection.secretHint'),
                placeholder: t('connection.typeNew'),
              })}
              {secretField({
                key: 'accessToken',
                stored: channel?.hasAccessToken ?? false,
                hint: channel?.accessTokenHint ?? null,
                replacing: draft.replaceToken,
                replaceKey: 'replaceToken',
                label: t('connection.token'),
                hintText: t('connection.tokenHint'),
                placeholder: t('connection.typeNew'),
              })}
              <p className="lc__verified" role="status">
                {verified}
              </p>
            </div>
          </section>

          <section className="lc__card" aria-labelledby={`${headingId}-reply`}>
            <h2 id={`${headingId}-reply`}>{t('autoReply.title')}</h2>
            <p className="lc__sub">{t('autoReply.sub')}</p>
            <div id="lc-field-autoReply">
              <TextField
                multiline
                label={t('autoReply.label')}
                value={draft.autoReplyText}
                onChange={(value) => update({ autoReplyText: value }, ['autoReply'])}
                isDisabled={disabled}
                isInvalid={!!errors.autoReply}
                description={`${draft.autoReplyText ? '' : `${t('autoReply.emptyHint')} · `}${t('autoReply.count', { count: [...draft.autoReplyText].length, limit: MAX_AUTO_REPLY })}`}
                errorMessage={
                  errors.autoReply ? t(errors.autoReply, { limit: MAX_AUTO_REPLY }) : undefined
                }
              />
            </div>
          </section>

          <section className="lc__card" aria-labelledby={`${headingId}-webhook`}>
            <h2 id={`${headingId}-webhook`}>{t('webhook.title')}</h2>
            <p className="lc__sub">{t('webhook.sub')}</p>
            {url ? (
              <pre className="lc__code lc__url" aria-label={t('webhook.label')} tabIndex={0}>
                <code>{url}</code>
              </pre>
            ) : (
              <p className="lc__empty">{t('webhook.afterSave')}</p>
            )}
            <div className="lc__actions">
              <Button size="sm" isDisabled={!url} onPress={copy}>
                {copied ? t('webhook.copied') : t('webhook.copy')}
              </Button>
              <span role="status" className="lc__sr">
                {copied ? t('webhook.copied') : ''}
              </span>
            </div>
            <h3 className="lc__subhead">{t('steps.title')}</h3>
            <ol className="lc__steps">
              {(['credentials', 'save', 'webhook', 'verify', 'autoResponse'] as const).map(
                (step) => (
                  <li key={step}>{t(`steps.${step}`)}</li>
                ),
              )}
            </ol>
            <p className="lc__sub">{t('quota')}</p>
          </section>
        </div>

        <aside className="lc__side">
          <section className="lc__card" aria-labelledby={`${headingId}-state`}>
            <h2 id={`${headingId}-state`}>{t('state.title')}</h2>
            <Switch
              isSelected={draft.enabled}
              onChange={(value) =>
                update({ enabled: value }, ['queue', 'channelSecret', 'accessToken'])
              }
              isDisabled={disabled}
            >
              {t('state.toggle')}
            </Switch>
            <p className="lc__sub">{t(channel?.enabled ? 'state.onHint' : 'state.offHint')}</p>
            <h3 className="lc__subhead">{t('state.required')}</h3>
            <ul className="lc__checklist">
              {(
                [
                  ['queue', requirements.queue, 'state.needQueue'],
                  ['channelSecret', requirements.secret, 'state.needSecret'],
                  ['accessToken', requirements.token, 'state.needToken'],
                ] as const
              ).map(([field, met, label]) => (
                <li key={field} className={met ? 'lc__check lc__check--met' : 'lc__check'}>
                  <span aria-hidden="true" className="lc__check-mark">
                    {met ? '✓' : '!'}
                  </span>
                  <span>{t(label)}</span>
                  {!met && canEdit ? (
                    <Button size="sm" variant="ghost" onPress={() => focusField(field)}>
                      {t('state.goToField')}
                    </Button>
                  ) : null}
                </li>
              ))}
            </ul>
            {attempted && draft.enabled && missing > 0 ? (
              <p className="lc__error" role="alert">
                {t('state.cannotEnable', { count: missing })}
              </p>
            ) : null}
          </section>

          {canEdit ? (
            <div className="lc__buttons">
              <Button
                variant="primary"
                isDisabled={pending || (!dirty && !first)}
                onPress={() => void save()}
              >
                {pending ? t('saving') : first ? tc('detail.create') : t('save')}
              </Button>
              <Button
                isDisabled={pending || !dirty}
                onPress={() => {
                  setDraft(base);
                  setErrors({});
                  setIconError(undefined);
                  setFailure(undefined);
                  setAttempted(false);
                }}
              >
                {t('cancel')}
              </Button>
            </div>
          ) : null}
          {settings.lastSaved ? (
            <p className="lc__meta">
              {settings.lastSaved.byName
                ? t('lastSaved', {
                    when: new Date(settings.lastSaved.at).toLocaleString(locale),
                    name: settings.lastSaved.byName,
                  })
                : t('lastSavedUnknown', {
                    when: new Date(settings.lastSaved.at).toLocaleString(locale),
                  })}
            </p>
          ) : null}
        </aside>
      </div>
      <Dialog
        isOpen={leaving}
        onOpenChange={setLeaving}
        title={tc('discard.title')}
        role="alertdialog"
        footer={(close) => (
          <>
            <Button autoFocus onPress={close}>
              {tc('discard.keep')}
            </Button>
            <Button
              variant="danger"
              onPress={() => {
                close();
                onBack();
              }}
            >
              {tc('discard.confirm')}
            </Button>
          </>
        )}
      >
        <p>
          {tc('discard.body', {
            name: nameShown || draft.displayName.trim() || tc('types.line.label'),
          })}
        </p>
      </Dialog>
    </main>
  );
}
