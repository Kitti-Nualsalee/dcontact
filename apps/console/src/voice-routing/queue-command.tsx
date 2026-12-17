import { useEffect, useRef, useState } from 'react';
import { useTranslation } from '@d-contact/i18n/react';
import { Button, TextField } from '@d-contact/ui-react';
import { CatalogApiError, type Capabilities, type CatalogItem } from './api.js';
import { allPages, type ConfigApi } from './config-api.js';
import { useFocusAfterRender } from './use-focus-after-render.js';

type Command = NonNullable<Parameters<ConfigApi['queue']>[1]>;
type Values = Pick<
  Command,
  | 'distribution'
  | 'hours'
  | 'transfers'
  | 'recordingEnabled'
  | 'recordingPauseEnabled'
  | 'transcription'
>;

function storedCommand(key: string): string | undefined {
  try {
    const id = sessionStorage.getItem(key);
    return id && /^[0-9a-f-]{36}$/.test(id) ? id : undefined;
  } catch {
    return undefined;
  }
}

/** What a failed save means: the server refused it, or nobody knows whether it was saved. */
export const refused = (error: unknown) =>
  error instanceof CatalogApiError &&
  error.code !== 'COMMAND_PAYLOAD_MISMATCH' &&
  ((error.status >= 400 && error.status < 500 && error.status !== 408) ||
    ['RESOURCE_POLICY_NOT_READY', 'CAPABILITY_NOT_READY'].includes(error.code));
const codeOf = (failure: unknown) => (failure instanceof CatalogApiError ? failure.code : 'FAILED');

/** A reason the server accepts for a change of a queue. */
export function reasonIsValid(reason: string): boolean {
  const text = reason.trim();
  return !!text && Array.from(text).length <= 500 && !/[\p{Cc}\p{Cf}]/u.test(text);
}

export interface QueuePanelProps {
  api: ConfigApi;
  identityKey: string;
  queue: CatalogItem;
  /** saved here, on top of the revision `from` */
  onSaved(queue: CatalogItem, from: number): void;
  /** read again, because someone else changed the queue */
  onRead(queue: CatalogItem): void;
}

/** Saves one tab of a managed queue as a command with a reason, and finds out what became of it after a lost answer. */
export function useQueueCommand({
  api,
  identityKey,
  queue,
  panel,
  onSaved,
  onRead,
}: QueuePanelProps & { panel: string }) {
  const [access, setAccess] = useState<'edit' | 'read' | 'notReady'>();
  const [capabilities, setCapabilities] = useState<Capabilities>();
  const [queues, setQueues] = useState<CatalogItem[]>();
  const [loadFailed, setLoadFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  // only the id is kept in the browser: enough to ask the server what became of the command after a reload
  const storageKey = `dc:voice-config:${identityKey}:${panel}:${queue.id}`;
  const [unknown, setUnknown] = useState(() => storedCommand(storageKey));
  const [error, setError] = useState<string>();
  const [saved, setSaved] = useState(false);
  const alive = useRef(true);
  const focusLater = useFocusAfterRender();
  const alert = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const confirmation = useRef<HTMLParagraphElement>(null);

  function remember(commandId: string | undefined) {
    setUnknown(commandId);
    try {
      if (commandId) sessionStorage.setItem(storageKey, commandId);
      else sessionStorage.removeItem(storageKey);
    } catch {
      /* storage disabled: the id stays in the page's memory */
    }
  }

  const load = () => {
    setLoadFailed(false);
    Promise.all([api.capabilities(), allPages((cursor) => api.catalog('queues', cursor))]).then(
      ([capabilities, items]) => {
        if (!alive.current) return;
        setCapabilities(capabilities);
        setAccess(
          !capabilities.canWrite ? 'read' : capabilities.configuration.ready ? 'edit' : 'notReady',
        );
        setQueues(items);
      },
      () => {
        if (alive.current) setLoadFailed(true);
      },
    );
  };
  useEffect(() => {
    alive.current = true;
    load();
    return () => {
      alive.current = false;
    };
  }, [api]);

  function failed(code: string) {
    setError(code);
    focusLater(() => alert.current);
  }
  function succeeded(result: CatalogItem, from: number) {
    remember(undefined);
    setSaved(true);
    onSaved(result, from);
    // the Save button turns off once the queue is saved, so the keyboard needs somewhere to continue
    focusLater(() => confirmation.current);
  }
  function settle() {
    if (alive.current) setSaving(false);
  }

  function save(reason: string, values: Values) {
    const command: Command = {
      commandId: crypto.randomUUID(),
      expectedRevision: queue.configRevision!,
      reasonCode: 'ADMIN_CONFIGURATION',
      reason: reason.trim(),
      ...values,
    };
    setSaving(true);
    setSaved(false);
    setError(undefined);
    remember(command.commandId);
    api
      .queue(queue.id, command)
      .then(
        (result) => {
          if (alive.current) succeeded(result, command.expectedRevision);
          else remember(undefined);
        },
        (failure: unknown) => {
          if (!alive.current) return;
          if (refused(failure)) remember(undefined);
          failed(codeOf(failure));
        },
      )
      .finally(settle);
  }

  /** Asks the server whether the last save arrived. If it did not, the form opens again with the draft in it. */
  function check(commandId: string) {
    setSaving(true);
    setSaved(false);
    setError(undefined);
    api
      .command(commandId)
      .then(() => api.queue(queue.id))
      .then(
        (result) => {
          if (alive.current) succeeded(result, (result.configRevision ?? 1) - 1);
        },
        (failure: unknown) => {
          if (!alive.current) return;
          const missing = failure instanceof CatalogApiError && failure.status === 404;
          if (missing) remember(undefined);
          failed(missing ? 'NOT_SAVED' : codeOf(failure));
        },
      )
      .finally(settle);
  }

  function readLatest() {
    setSaving(true);
    api
      .queue(queue.id)
      .then(
        (result) => {
          if (!alive.current) return;
          setError(undefined);
          onRead(result);
          focusLater(() => heading.current);
        },
        (failure: unknown) => {
          if (alive.current) failed(codeOf(failure));
        },
      )
      .finally(settle);
  }

  return {
    access,
    capabilities,
    queues,
    loadFailed,
    load,
    saving,
    unknown,
    error,
    saved,
    save,
    check,
    readLatest,
    /** the form changed: what was said about the last save no longer holds */
    touched() {
      if (error !== 'REVISION_CONFLICT') setError(undefined);
      setSaved(false);
    },
    locked: access !== 'edit' || saving || !!unknown,
    stale: error === 'REVISION_CONFLICT',
    readOnly: access === 'read' || access === 'notReady',
    alert,
    heading,
    confirmation,
  };
}
type QueueCommand = ReturnType<typeof useQueueCommand>;

/** What stands between the title of the tab and its fields. */
export function QueuePanelNotes({
  command,
  kept,
  onUseSaved,
}: {
  command: QueueCommand;
  /** someone else saved other values while the Admin was typing */
  kept: boolean;
  onUseSaved(): void;
}) {
  const { t } = useTranslation('voiceRouting');
  const focusLater = useFocusAfterRender();
  return (
    <>
      {command.readOnly ? (
        <p className="vr-note">
          {t(
            command.access === 'read' ? 'distribution.access.read' : 'distribution.access.notReady',
          )}
        </p>
      ) : null}
      {kept ? (
        <div className="vr-note" role="status">
          <p>{t('distribution.kept')}</p>
          <Button
            onPress={() => {
              onUseSaved();
              // this button goes away with the note
              focusLater(() => command.heading.current);
            }}
            isDisabled={command.saving}
          >
            {t('distribution.useSaved')}
          </Button>
        </div>
      ) : null}
      {command.loadFailed ? (
        <div role="alert" className="vr-alert">
          <p>{t('errors.FAILED')}</p>
          <Button onPress={command.load}>{t('retry')}</Button>
        </div>
      ) : null}
    </>
  );
}

/** The reason, the Save button and what became of the last save. */
export function QueuePanelSave({
  command,
  reason,
  onReason,
  reasonMissing,
  dirty,
  onSave,
  saveLabel,
  savedLabel,
  hint,
  errors = 'distribution.errors',
}: {
  command: QueueCommand;
  reason: string;
  onReason(reason: string): void;
  reasonMissing: boolean;
  dirty: boolean;
  onSave(): void;
  saveLabel: string;
  savedLabel: string;
  hint?: string;
  /** where the messages of this tab are; what it does not have is read from the Distribution tab */
  errors?: string;
}) {
  const { t: translate } = useTranslation('voiceRouting');
  const t = translate as unknown as (keys: string | string[]) => string;
  const { access, saving, unknown, error, saved, stale, locked, loadFailed } = command;
  return (
    <>
      {command.readOnly ? null : (
        <div className="vr-save">
          <TextField
            label={t('config.reason')}
            value={reason}
            onChange={onReason}
            isDisabled={locked}
            {...(reasonMissing
              ? { isInvalid: true, errorMessage: t('distribution.problems.reason') }
              : {})}
          />
          {hint ? <p className="vr-hint">{hint}</p> : null}
          <Button variant="primary" onPress={onSave} isDisabled={locked || !dirty || stale}>
            {saveLabel}
          </Button>
          <p role="status" className="vr-hint">
            {saving
              ? t('saving')
              : !access && !loadFailed
                ? t('loading')
                : access && !dirty && !unknown && !saved
                  ? t('distribution.unchanged')
                  : ''}
          </p>
        </div>
      )}
      {saved ? (
        <p ref={command.confirmation} role="status" tabIndex={-1} className="vr-note">
          {savedLabel}
        </p>
      ) : null}
      {error || unknown ? (
        <div ref={command.alert} role="alert" tabIndex={-1} className="vr-error">
          {saving ? null : (
            <>
              <p>
                {unknown
                  ? t('distribution.unknown')
                  : t([
                      `${errors}.${error}`,
                      `distribution.errors.${error}`,
                      `errors.${error}`,
                      'errors.FAILED',
                    ])}
              </p>
              {unknown ? (
                <Button onPress={() => command.check(unknown)}>{t('distribution.check')}</Button>
              ) : stale ? (
                <Button onPress={command.readLatest}>{t('distribution.readLatest')}</Button>
              ) : null}
            </>
          )}
        </div>
      ) : null}
    </>
  );
}
