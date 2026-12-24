/**
 * #1331: bots and endpoints a flow reaches outside through (ADR-042 §10). An Admin adds and changes
 * them, a Supervisor reads. Nothing is deleted: a published flow may still name one, so it is turned
 * off instead. An endpoint's secret is shown once, when it is made or replaced.
 */
import { OUTBOUND_EXTERNAL_NUMBER } from '@d-contact/shared/src/outbound-voice.js';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from '@d-contact/i18n/react';
import {
  parseSimulatorScript,
  sampleSimulatorScript,
  type SimulatorScript,
} from '@d-contact/flow-engine';
import {
  Badge,
  Button,
  Cell,
  Checkbox,
  Column,
  Dialog,
  Row,
  Select,
  Table,
  TableBody,
  TableHeader,
  TextField,
  toastQueue,
} from '@d-contact/ui-react';
import { errorText, type FlowT } from './labels.js';
import {
  REDACT_KINDS,
  type AutomationApi,
  type AutomationList,
  type AutomationParticipant,
  type FlowConnection,
  type ParticipantKind,
  type RedactKind,
} from './automation-api.js';

const AUTOMATION_ERRORS = ['NAME_TAKEN', 'REVISION_CONFLICT', 'STORAGE_UNAVAILABLE'];
const TIMEOUT_SEC = { min: 0.2, max: 20, default: 5 };
const LIMIT_MAX = 10_000_000;
/** #1365 a voice bot must have a monthly limit (every call to it costs an outside call): what the form offers */
const VOICE_LIMIT_DEFAULT = '1000';

function automationError(t: FlowT, error: unknown): string {
  const code = (error as { code?: string } | undefined)?.code;
  const field = (error as { field?: string } | undefined)?.field;
  if (code === 'VALIDATION_FAILED' && field === 'baseUrl') return t('automation.error.baseUrl');
  if (code === 'VALIDATION_FAILED' && field === 'dialNumber')
    return t('automation.error.dialNumber');
  if (code === 'VALIDATION_FAILED' && field === 'monthlySessionLimit')
    return t('automation.error.limitVoice');
  if (code === 'VALIDATION_FAILED' && field?.startsWith('script'))
    return t('automation.error.script');
  return code && AUTOMATION_ERRORS.includes(code)
    ? t(`automation.error.${code}` as never)
    : errorText(t, error);
}

type State =
  | { status: 'loading' }
  | { status: 'error'; forbidden: boolean }
  | { status: 'ready'; data: AutomationList };

type DialogState =
  | { kind: 'connection'; connection: FlowConnection | null }
  | { kind: 'participant'; participant: AutomationParticipant | null }
  | { kind: 'secret'; connection: FlowConnection; secret: string; replaced: boolean }
  | { kind: 'rotate'; connection: FlowConnection }
  | {
      kind: 'turnOff';
      target: { connection: FlowConnection } | { participant: AutomationParticipant };
    };

export function AutomationPage({ api }: { api: AutomationApi }) {
  const { t } = useTranslation('flows');
  const [state, setState] = useState<State>({ status: 'loading' });
  const [dialog, setDialog] = useState<DialogState | null>(null);

  const load = useCallback(
    () =>
      api.list().then(
        (data) => setState({ status: 'ready', data }),
        (error: { status?: number }) =>
          setState({ status: 'error', forbidden: error.status === 403 }),
      ),
    [api],
  );
  useEffect(() => {
    void load();
  }, [load]);

  if (state.status === 'error' && state.forbidden)
    return (
      <section className="flows-notice" role="note">
        <h1 id="flows-page-title" tabIndex={-1}>
          {t('automation.title')}
        </h1>
        <p>{t('automation.forbidden')}</p>
      </section>
    );

  const ready = state.status === 'ready' ? state.data : undefined;
  const canEdit = !!ready?.canEdit;
  const done = (title: string) => {
    toastQueue.add({ title, tone: 'success' }, { timeout: 4000 });
    setDialog(null);
    void load();
  };
  const connectionName = (id: string | null) =>
    ready?.connections.find((connection) => connection.id === id)?.name ?? null;
  const switchOn = (
    target: { connection: FlowConnection } | { participant: AutomationParticipant },
  ) => {
    const work =
      'connection' in target
        ? api.updateConnection(target.connection.id, {
            expectedRevision: target.connection.revision,
            enabled: true,
          })
        : api.updateParticipant(target.participant.id, {
            expectedRevision: target.participant.revision,
            enabled: true,
          });
    const name = 'connection' in target ? target.connection.name : target.participant.name;
    work.then(
      () => done(t('automation.turnedOn', { name })),
      (error) => {
        toastQueue.add({ title: automationError(t, error), tone: 'critical' }, { timeout: 8000 });
        void load();
      },
    );
  };

  return (
    <section className="flows-list" aria-busy={state.status === 'loading'}>
      <header className="flows-head">
        <div>
          <h1 id="flows-page-title" tabIndex={-1}>
            {t('automation.title')}
          </h1>
          <p>{t('automation.subtitle')}</p>
        </div>
      </header>
      {ready && !canEdit ? (
        <p className="flows-banner" role="note">
          {t('automation.readOnly')}
        </p>
      ) : null}
      {state.status === 'error' ? (
        <div className="flows-banner flows-banner-critical" role="alert">
          <span>{t('automation.loadFailed')}</span>
          <Button
            size="sm"
            onPress={() => {
              setState({ status: 'loading' });
              void load();
            }}
          >
            {t('error.retry')}
          </Button>
        </div>
      ) : null}
      {state.status === 'loading' ? (
        <div className="flows-skeleton" aria-label={t('automation.loading')}>
          {Array.from({ length: 6 }, (_, index) => (
            <span key={index} />
          ))}
        </div>
      ) : null}

      {ready ? (
        <>
          <section className="flows-automation-part" aria-labelledby="automation-bots">
            <header className="flows-automation-head">
              <div>
                <h2 id="automation-bots">{t('automation.bots.title')}</h2>
                <p className="flows-muted">{t('automation.bots.subtitle')}</p>
              </div>
              {canEdit ? (
                <Button
                  variant="primary"
                  onPress={() => setDialog({ kind: 'participant', participant: null })}
                >
                  {t('automation.bots.add')}
                </Button>
              ) : null}
            </header>
            {ready.participants.length === 0 ? (
              <div className="flows-empty">
                <h3>{t('automation.bots.empty.title')}</h3>
                <p>
                  {t(canEdit ? 'automation.bots.empty.body' : 'automation.bots.empty.readOnly')}
                </p>
              </div>
            ) : (
              <Table aria-labelledby="automation-bots" className="flows-table flows-automation">
                <TableHeader>
                  <Column isRowHeader>{t('automation.col.name')}</Column>
                  <Column>{t('automation.col.kind')}</Column>
                  <Column>{t('automation.col.sessions')}</Column>
                  <Column>{t('automation.col.status')}</Column>
                  {canEdit ? <Column>{t('automation.col.actions')}</Column> : null}
                </TableHeader>
                <TableBody>
                  {ready.participants.map((participant) => {
                    const endpoint = connectionName(participant.connectionId);
                    const limit = participant.monthlySessionLimit;
                    const nearLimit =
                      limit !== null && participant.sessionsThisMonth >= limit * 0.9;
                    return (
                      <Row key={participant.id} id={participant.id} textValue={participant.name}>
                        <Cell>
                          <span className="flows-prompt-name">{participant.name}</span>
                        </Cell>
                        <Cell>
                          <span className="flows-automation-kind">
                            <span>{t(`automation.kind.${participant.kind}`)}</span>
                            {participant.kind === 'VOICE_SIP' && participant.dialNumber ? (
                              <span className="flows-muted">
                                {endpoint
                                  ? t('automation.bots.calls', {
                                      number: participant.dialNumber,
                                      name: endpoint,
                                    })
                                  : `${participant.dialNumber} · ${t('automation.bots.noEndpoint')}`}
                              </span>
                            ) : participant.kind !== 'SIMULATOR' ? (
                              <span className="flows-muted">
                                {endpoint
                                  ? t('automation.bots.via', { name: endpoint })
                                  : t('automation.bots.noEndpoint')}
                              </span>
                            ) : null}
                          </span>
                        </Cell>
                        <Cell>
                          <span
                            className="flows-numeric"
                            data-tone={nearLimit ? 'warning' : undefined}
                          >
                            {limit === null
                              ? t('automation.sessionsUnlimited', {
                                  count: participant.sessionsThisMonth,
                                })
                              : t('automation.sessionsOf', {
                                  count: participant.sessionsThisMonth,
                                  limit,
                                })}
                          </span>
                          {nearLimit ? (
                            <Badge tone="attention">{t('automation.nearLimit')}</Badge>
                          ) : null}
                        </Cell>
                        <Cell>
                          <Badge tone={participant.enabled ? 'success' : 'neutral'}>
                            {t(participant.enabled ? 'automation.on' : 'automation.off')}
                          </Badge>
                        </Cell>
                        {canEdit ? (
                          <Cell>
                            <span className="flows-row-actions">
                              <Button
                                size="sm"
                                aria-label={t('automation.editNamed', { name: participant.name })}
                                onPress={() => setDialog({ kind: 'participant', participant })}
                              >
                                {t('automation.edit')}
                              </Button>
                              <Button
                                size="sm"
                                aria-label={t(
                                  participant.enabled
                                    ? 'automation.turnOffNamed'
                                    : 'automation.turnOnNamed',
                                  { name: participant.name },
                                )}
                                onPress={() =>
                                  participant.enabled
                                    ? setDialog({ kind: 'turnOff', target: { participant } })
                                    : switchOn({ participant })
                                }
                              >
                                {t(
                                  participant.enabled ? 'automation.turnOff' : 'automation.turnOn',
                                )}
                              </Button>
                            </span>
                          </Cell>
                        ) : null}
                      </Row>
                    );
                  })}
                </TableBody>
              </Table>
            )}
          </section>

          <section className="flows-automation-part" aria-labelledby="automation-endpoints">
            <header className="flows-automation-head">
              <div>
                <h2 id="automation-endpoints">{t('automation.endpoints.title')}</h2>
                <p className="flows-muted">{t('automation.endpoints.subtitle')}</p>
              </div>
              {canEdit ? (
                <Button
                  id="automation-add-endpoint"
                  variant="primary"
                  isDisabled={!ready.secretsAvailable}
                  onPress={() => setDialog({ kind: 'connection', connection: null })}
                >
                  {t('automation.endpoints.add')}
                </Button>
              ) : null}
            </header>
            {canEdit && !ready.secretsAvailable ? (
              <p className="flows-banner" role="note">
                {t('automation.endpoints.noSecrets')}
              </p>
            ) : null}
            {ready.connections.length === 0 ? (
              <div className="flows-empty">
                <h3>{t('automation.endpoints.empty.title')}</h3>
                <p>
                  {t(
                    canEdit
                      ? 'automation.endpoints.empty.body'
                      : 'automation.endpoints.empty.readOnly',
                  )}
                </p>
              </div>
            ) : (
              <Table
                aria-labelledby="automation-endpoints"
                className="flows-table flows-automation"
              >
                <TableHeader>
                  <Column isRowHeader>{t('automation.col.name')}</Column>
                  <Column>{t('automation.col.address')}</Column>
                  <Column>{t('automation.col.secret')}</Column>
                  <Column>{t('automation.col.status')}</Column>
                  {canEdit ? <Column>{t('automation.col.actions')}</Column> : null}
                </TableHeader>
                <TableBody>
                  {ready.connections.map((connection) => (
                    <Row key={connection.id} id={connection.id} textValue={connection.name}>
                      <Cell>
                        <span className="flows-prompt-name">{connection.name}</span>
                      </Cell>
                      <Cell>
                        <span className="flows-automation-url">{connection.baseUrl}</span>
                        <span className="flows-muted">
                          {t('automation.waitsUpTo', { count: connection.timeoutMs / 1000 })}
                        </span>
                      </Cell>
                      <Cell>
                        <span className="flows-numeric flows-automation-hint">
                          {connection.secretHint
                            ? t('automation.secretEnds', { hint: connection.secretHint })
                            : t('automation.secretNone')}
                        </span>
                      </Cell>
                      <Cell>
                        <Badge tone={connection.enabled ? 'success' : 'neutral'}>
                          {t(connection.enabled ? 'automation.on' : 'automation.off')}
                        </Badge>
                      </Cell>
                      {canEdit ? (
                        <Cell>
                          <span className="flows-row-actions">
                            <Button
                              size="sm"
                              aria-label={t('automation.editNamed', { name: connection.name })}
                              onPress={() => setDialog({ kind: 'connection', connection })}
                            >
                              {t('automation.edit')}
                            </Button>
                            <Button
                              size="sm"
                              id={`automation-rotate-${connection.id}`}
                              isDisabled={!ready.secretsAvailable}
                              aria-label={t('automation.rotateNamed', { name: connection.name })}
                              onPress={() => setDialog({ kind: 'rotate', connection })}
                            >
                              {t('automation.rotate')}
                            </Button>
                            <Button
                              size="sm"
                              aria-label={t(
                                connection.enabled
                                  ? 'automation.turnOffNamed'
                                  : 'automation.turnOnNamed',
                                { name: connection.name },
                              )}
                              onPress={() =>
                                connection.enabled
                                  ? setDialog({ kind: 'turnOff', target: { connection } })
                                  : switchOn({ connection })
                              }
                            >
                              {t(connection.enabled ? 'automation.turnOff' : 'automation.turnOn')}
                            </Button>
                          </span>
                        </Cell>
                      ) : null}
                    </Row>
                  ))}
                </TableBody>
              </Table>
            )}
          </section>
        </>
      ) : null}

      {dialog?.kind === 'connection' ? (
        <ConnectionDialog
          api={api}
          connection={dialog.connection}
          onClose={() => setDialog(null)}
          onSaved={(connection, secret) => {
            if (secret) {
              void load();
              setDialog({ kind: 'secret', connection, secret, replaced: false });
            } else done(t('automation.saved', { name: connection.name }));
          }}
        />
      ) : null}
      {dialog?.kind === 'participant' && ready ? (
        <ParticipantDialog
          api={api}
          participant={dialog.participant}
          connections={ready.connections}
          onClose={() => setDialog(null)}
          onSaved={(participant) => done(t('automation.saved', { name: participant.name }))}
        />
      ) : null}
      {dialog?.kind === 'rotate' ? (
        <RotateDialog
          api={api}
          connection={dialog.connection}
          onClose={() => setDialog(null)}
          onDone={(connection, secret) => {
            void load();
            setDialog({ kind: 'secret', connection, secret, replaced: true });
          }}
        />
      ) : null}
      {dialog?.kind === 'secret' ? (
        <SecretDialog
          name={dialog.connection.name}
          secret={dialog.secret}
          replaced={dialog.replaced}
          onClose={() => {
            // the dialog that opened this one is gone: go back to the button that started it
            const back = dialog.replaced
              ? `automation-rotate-${dialog.connection.id}`
              : 'automation-add-endpoint';
            setDialog(null);
            requestAnimationFrame(() => window.document.getElementById(back)?.focus());
          }}
        />
      ) : null}
      {dialog?.kind === 'turnOff' ? (
        <TurnOffDialog
          api={api}
          target={dialog.target}
          onClose={() => setDialog(null)}
          onDone={(name) => done(t('automation.turnedOff', { name }))}
        />
      ) : null}
    </section>
  );
}

/** Moves to the field an error is about, so keyboard and screen reader users meet it. */
function useFocusInvalid(error: unknown) {
  const form = useRef<HTMLFormElement>(null);
  useEffect(() => {
    if (error) form.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  }, [error]);
  return form;
}

function ConnectionDialog({
  api,
  connection,
  onClose,
  onSaved,
}: {
  api: AutomationApi;
  connection: FlowConnection | null;
  onClose: () => void;
  onSaved: (connection: FlowConnection, secret: string | null) => void;
}) {
  const { t } = useTranslation('flows');
  const [name, setName] = useState(connection?.name ?? '');
  const [baseUrl, setBaseUrl] = useState(connection?.baseUrl ?? 'https://');
  const [timeout, setTimeoutText] = useState(
    String(connection ? connection.timeoutMs / 1000 : TIMEOUT_SEC.default),
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{
    field: 'name' | 'baseUrl' | 'timeout' | null;
    text: string;
  } | null>(null);
  const form = useFocusInvalid(error);
  const seconds = Number(timeout);
  const submit = () => {
    if (busy) return;
    if (!name.trim()) return setError({ field: 'name', text: t('automation.nameRequired') });
    // the deployment decides whether plain http is allowed; the server says so on this field
    if (!/^https?:\/\/[^\s/]+/.test(baseUrl.trim()))
      return setError({ field: 'baseUrl', text: t('automation.error.baseUrl') });
    if (!Number.isFinite(seconds) || seconds < TIMEOUT_SEC.min || seconds > TIMEOUT_SEC.max)
      return setError({
        field: 'timeout',
        text: t('settings.numberRange', { min: TIMEOUT_SEC.min, max: TIMEOUT_SEC.max }),
      });
    setBusy(true);
    const body = {
      name: name.trim(),
      baseUrl: baseUrl.trim(),
      timeoutMs: Math.round(seconds * 1000),
    };
    // an edit sends only what changed, so a value set another way is kept as it is
    const changes = connection
      ? Object.fromEntries(
          Object.entries(body).filter(
            ([key, value]) => connection[key as keyof typeof body] !== value,
          ),
        )
      : body;
    const work = connection
      ? api
          .updateConnection(connection.id, { ...changes, expectedRevision: connection.revision })
          .then((result) => onSaved(result.connection, null))
      : api.createConnection(body).then((result) => onSaved(result.connection, result.secret));
    work.catch((failure: { code?: string; field?: string }) => {
      setBusy(false);
      setError({
        field:
          failure.code === 'NAME_TAKEN' ? 'name' : failure.field === 'baseUrl' ? 'baseUrl' : null,
        text: automationError(t, failure),
      });
    });
  };
  const fieldError = (field: 'name' | 'baseUrl' | 'timeout') =>
    error?.field === field ? error.text : undefined;
  return (
    <Dialog
      isOpen
      onOpenChange={(open) => (!open && !busy ? onClose() : undefined)}
      title={t(connection ? 'automation.endpoints.editTitle' : 'automation.endpoints.addTitle')}
      footer={() => (
        <>
          <Button onPress={onClose} isDisabled={busy}>
            {t('create.cancel')}
          </Button>
          <Button variant="primary" type="submit" form="automation-endpoint-form" isPending={busy}>
            {t(connection ? 'automation.save' : 'automation.endpoints.create')}
          </Button>
        </>
      )}
    >
      <form
        id="automation-endpoint-form"
        ref={form}
        className="flows-form"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <TextField
          autoFocus
          label={t('automation.col.name')}
          value={name}
          maxLength={80}
          isRequired
          validationBehavior="aria"
          isInvalid={!!fieldError('name')}
          errorMessage={fieldError('name')}
          onChange={(value) => {
            setName(value);
            setError(null);
          }}
        />
        <TextField
          label={t('automation.col.address')}
          description={t('automation.endpoints.addressHelp')}
          value={baseUrl}
          type="url"
          maxLength={500}
          isRequired
          validationBehavior="aria"
          isInvalid={!!fieldError('baseUrl')}
          errorMessage={fieldError('baseUrl')}
          onChange={(value) => {
            setBaseUrl(value);
            setError(null);
          }}
        />
        <TextField
          label={t('automation.endpoints.timeout')}
          description={t('automation.endpoints.timeoutHelp')}
          value={timeout}
          inputMode="numeric"
          validationBehavior="aria"
          isInvalid={!!fieldError('timeout')}
          errorMessage={fieldError('timeout')}
          onChange={(value) => {
            setTimeoutText(value);
            setError(null);
          }}
        />
        {connection ? null : <p className="flows-muted">{t('automation.endpoints.secretNote')}</p>}
        {error && error.field === null ? (
          <p className="flows-error" role="alert">
            {error.text}
          </p>
        ) : null}
      </form>
    </Dialog>
  );
}

function SecretDialog({
  name,
  secret,
  replaced,
  onClose,
}: {
  name: string;
  secret: string;
  replaced: boolean;
  onClose: () => void;
}) {
  const { t } = useTranslation('flows');
  const [copied, setCopied] = useState<'yes' | 'failed' | null>(null);
  const copy = () => {
    // there is no clipboard outside a secure page
    if (!navigator.clipboard?.writeText) return setCopied('failed');
    navigator.clipboard.writeText(secret).then(
      () => setCopied('yes'),
      () => setCopied('failed'),
    );
  };
  return (
    <Dialog
      isOpen
      isDismissable={false}
      // shown once: only a deliberate press closes it
      isKeyboardDismissDisabled
      onOpenChange={(open) => (!open ? onClose() : undefined)}
      title={t('automation.secret.title', { name })}
      footer={() => (
        <Button variant="primary" onPress={onClose}>
          {t('automation.secret.done')}
        </Button>
      )}
    >
      <p className="flows-break">
        {t(replaced ? 'automation.secret.replacedBody' : 'automation.secret.body')}
      </p>
      <div className="flows-automation-secret">
        <code aria-label={t('automation.secret.label')}>{secret}</code>
        <Button size="sm" onPress={() => void copy()}>
          {t('automation.secret.copy')}
        </Button>
      </div>
      <p className="flows-muted" role="status">
        {copied === 'yes'
          ? t('automation.secret.copied')
          : copied === 'failed'
            ? t('automation.secret.copyFailed')
            : ''}
      </p>
      <p className="flows-muted">{t('automation.secret.how')}</p>
    </Dialog>
  );
}

function RotateDialog({
  api,
  connection,
  onClose,
  onDone,
}: {
  api: AutomationApi;
  connection: FlowConnection;
  onClose: () => void;
  onDone: (connection: FlowConnection, secret: string) => void;
}) {
  const { t } = useTranslation('flows');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = () => {
    if (busy) return;
    setBusy(true);
    api.rotateSecret(connection.id, { expectedRevision: connection.revision }).then(
      (result) => onDone(result.connection, result.secret),
      (failure) => {
        setBusy(false);
        setError(automationError(t, failure));
      },
    );
  };
  return (
    <Dialog
      isOpen
      onOpenChange={(open) => (!open && !busy ? onClose() : undefined)}
      title={t('automation.rotateTitle', { name: connection.name })}
      role="alertdialog"
      describedBy="automation-rotate-body"
      footer={() => (
        <>
          <Button onPress={onClose} isDisabled={busy}>
            {t('create.cancel')}
          </Button>
          <Button variant="danger" onPress={submit} isPending={busy}>
            {t('automation.rotate')}
          </Button>
        </>
      )}
    >
      <p id="automation-rotate-body" className="flows-break">
        {t('automation.rotateBody')}
      </p>
      {error ? (
        <p className="flows-error" role="alert">
          {error}
        </p>
      ) : null}
    </Dialog>
  );
}

function TurnOffDialog({
  api,
  target,
  onClose,
  onDone,
}: {
  api: AutomationApi;
  target: { connection: FlowConnection } | { participant: AutomationParticipant };
  onClose: () => void;
  onDone: (name: string) => void;
}) {
  const { t } = useTranslation('flows');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const endpoint = 'connection' in target;
  const name = endpoint ? target.connection.name : target.participant.name;
  const submit = () => {
    if (busy) return;
    setBusy(true);
    const work = endpoint
      ? api.updateConnection(target.connection.id, {
          expectedRevision: target.connection.revision,
          enabled: false,
        })
      : api.updateParticipant(target.participant.id, {
          expectedRevision: target.participant.revision,
          enabled: false,
        });
    work.then(
      () => onDone(name),
      (failure) => {
        setBusy(false);
        setError(automationError(t, failure));
      },
    );
  };
  return (
    <Dialog
      isOpen
      onOpenChange={(open) => (!open && !busy ? onClose() : undefined)}
      title={t('automation.turnOffTitle', { name })}
      role="alertdialog"
      describedBy="automation-turn-off-body"
      footer={() => (
        <>
          <Button onPress={onClose} isDisabled={busy}>
            {t('create.cancel')}
          </Button>
          <Button variant="danger" onPress={submit} isPending={busy}>
            {t('automation.turnOff')}
          </Button>
        </>
      )}
    >
      <p id="automation-turn-off-body" className="flows-break">
        {t(endpoint ? 'automation.turnOffEndpoint' : 'automation.turnOffBot')}
      </p>
      {error ? (
        <p className="flows-error" role="alert">
          {error}
        </p>
      ) : null}
    </Dialog>
  );
}

function scriptText(script: SimulatorScript | null): string {
  return JSON.stringify(script ?? sampleSimulatorScript(), null, 2);
}

function ParticipantDialog({
  api,
  participant,
  connections,
  onClose,
  onSaved,
}: {
  api: AutomationApi;
  participant: AutomationParticipant | null;
  connections: FlowConnection[];
  onClose: () => void;
  onSaved: (participant: AutomationParticipant) => void;
}) {
  const { t } = useTranslation('flows');
  const [name, setName] = useState(participant?.name ?? '');
  const [kind, setKind] = useState<ParticipantKind>(participant?.kind ?? 'SIMULATOR');
  const [connectionId, setConnectionId] = useState<string | null>(
    participant?.connectionId ?? connections.find((item) => item.enabled)?.id ?? null,
  );
  const [dialNumber, setDialNumber] = useState(participant?.dialNumber ?? '');
  const [script, setScript] = useState(scriptText(participant?.script ?? null));
  const [redact, setRedact] = useState<RedactKind[]>(participant?.redact ?? [...REDACT_KINDS]);
  const [limit, setLimit] = useState(
    participant?.monthlySessionLimit === null || participant?.monthlySessionLimit === undefined
      ? ''
      : String(participant.monthlySessionLimit),
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{
    field: 'name' | 'connection' | 'dialNumber' | 'script' | 'limit' | null;
    text: string;
  } | null>(null);
  const form = useFocusInvalid(error);
  const submit = () => {
    if (busy) return;
    if (!name.trim()) return setError({ field: 'name', text: t('automation.nameRequired') });
    let parsedScript: SimulatorScript | null = null;
    if (kind === 'SIMULATOR') {
      let raw: unknown;
      try {
        raw = JSON.parse(script);
      } catch {
        return setError({ field: 'script', text: t('automation.error.scriptJson') });
      }
      const checked = parseSimulatorScript(raw);
      if (!checked.ok)
        return setError({
          field: 'script',
          text: t('automation.error.scriptAt', { path: checked.path }),
        });
      parsedScript = checked.script;
    } else if (!connectionId)
      return setError({ field: 'connection', text: t('automation.bots.pickEndpoint') });
    else if (kind === 'VOICE_SIP' && !OUTBOUND_EXTERNAL_NUMBER.test(dialNumber.trim()))
      return setError({ field: 'dialNumber', text: t('automation.error.dialNumber') });
    const limitValue = limit.trim() === '' ? null : Number(limit);
    if (kind === 'VOICE_SIP' && limitValue === null)
      return setError({ field: 'limit', text: t('automation.error.limitVoice') });
    if (
      limitValue !== null &&
      (!Number.isInteger(limitValue) || limitValue < 1 || limitValue > LIMIT_MAX)
    )
      return setError({
        field: 'limit',
        text: t('settings.numberRange', { min: 1, max: LIMIT_MAX }),
      });
    setBusy(true);
    const body = {
      name: name.trim(),
      monthlySessionLimit: limitValue,
      ...(kind === 'SIMULATOR'
        ? { script: parsedScript }
        : {
            connectionId,
            redact,
            ...(kind === 'VOICE_SIP' ? { dialNumber: dialNumber.trim() } : {}),
          }),
    };
    const work = participant
      ? api.updateParticipant(participant.id, { ...body, expectedRevision: participant.revision })
      : api.createParticipant({ ...body, kind });
    work.then(
      (result) => onSaved(result.participant),
      (failure: { code?: string; field?: string }) => {
        setBusy(false);
        setError({
          field:
            failure.code === 'NAME_TAKEN'
              ? 'name'
              : failure.field === 'dialNumber'
                ? 'dialNumber'
                : failure.field === 'monthlySessionLimit'
                  ? 'limit'
                  : failure.field?.startsWith('script')
                    ? 'script'
                    : null,
          text: automationError(t, failure),
        });
      },
    );
  };
  const fieldError = (field: 'name' | 'connection' | 'dialNumber' | 'script' | 'limit') =>
    error?.field === field ? error.text : undefined;
  const endpointOptions = connections.map((connection) => ({
    id: connection.id,
    label: connection.enabled
      ? connection.name
      : t('automation.bots.endpointOff', { name: connection.name }),
  }));
  return (
    <Dialog
      isOpen
      onOpenChange={(open) => (!open && !busy ? onClose() : undefined)}
      title={t(participant ? 'automation.bots.editTitle' : 'automation.bots.addTitle')}
      footer={() => (
        <>
          <Button onPress={onClose} isDisabled={busy}>
            {t('create.cancel')}
          </Button>
          <Button variant="primary" type="submit" form="automation-bot-form" isPending={busy}>
            {t(participant ? 'automation.save' : 'automation.bots.create')}
          </Button>
        </>
      )}
    >
      <form
        id="automation-bot-form"
        ref={form}
        className="flows-form"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <TextField
          autoFocus
          label={t('automation.col.name')}
          value={name}
          maxLength={80}
          isRequired
          validationBehavior="aria"
          isInvalid={!!fieldError('name')}
          errorMessage={fieldError('name')}
          onChange={(value) => {
            setName(value);
            setError(null);
          }}
        />
        <Select
          label={t('automation.col.kind')}
          selectedKey={kind}
          isDisabled={!!participant}
          description={t(`automation.kindHelp.${kind}`)}
          onSelectionChange={(key) => {
            setKind(key as ParticipantKind);
            if (key === 'VOICE_SIP' && !limit.trim()) setLimit(VOICE_LIMIT_DEFAULT);
            setError(null);
          }}
          options={(['SIMULATOR', 'EXTERNAL_HTTP', 'VOICE_SIP'] as const).map((id) => ({
            id,
            label: t(`automation.kind.${id}`),
            isDisabled: id !== 'SIMULATOR' && connections.length === 0,
          }))}
        />
        {kind !== 'SIMULATOR' ? (
          <>
            {kind === 'VOICE_SIP' ? (
              <TextField
                label={t('automation.bots.dialNumber')}
                description={t('automation.bots.dialNumberHelp')}
                value={dialNumber}
                inputMode="tel"
                maxLength={16}
                isRequired
                validationBehavior="aria"
                isInvalid={!!fieldError('dialNumber')}
                errorMessage={fieldError('dialNumber')}
                onChange={(value) => {
                  setDialNumber(value);
                  setError(null);
                }}
              />
            ) : null}
            <Select
              label={t('automation.bots.endpoint')}
              placeholder={t('settings.pick')}
              selectedKey={connectionId}
              isInvalid={!!fieldError('connection')}
              errorMessage={fieldError('connection')}
              onSelectionChange={(key) => {
                setConnectionId(String(key));
                setError(null);
              }}
              options={endpointOptions}
            />
            <fieldset className="flows-automation-redact">
              <legend>{t('automation.bots.redact')}</legend>
              <p className="flows-muted">
                {t(
                  kind === 'VOICE_SIP'
                    ? 'automation.bots.redactHelpVoice'
                    : 'automation.bots.redactHelp',
                )}
              </p>
              {REDACT_KINDS.map((item) => (
                <Checkbox
                  key={item}
                  isSelected={redact.includes(item)}
                  onChange={(selected) =>
                    setRedact((current) =>
                      selected ? [...current, item] : current.filter((each) => each !== item),
                    )
                  }
                >
                  {t(`automation.redactKind.${item}`)}
                </Checkbox>
              ))}
            </fieldset>
          </>
        ) : (
          <TextField
            label={t('automation.bots.script')}
            description={t('automation.bots.scriptHelp')}
            value={script}
            multiline
            className="flows-automation-script"
            validationBehavior="aria"
            isInvalid={!!fieldError('script')}
            errorMessage={fieldError('script')}
            onChange={(value) => {
              setScript(value);
              setError(null);
            }}
          />
        )}
        <TextField
          label={t('automation.bots.limit')}
          description={t(
            kind === 'VOICE_SIP' ? 'automation.bots.limitHelpVoice' : 'automation.bots.limitHelp',
          )}
          isRequired={kind === 'VOICE_SIP'}
          value={limit}
          inputMode="numeric"
          validationBehavior="aria"
          isInvalid={!!fieldError('limit')}
          errorMessage={fieldError('limit')}
          onChange={(value) => {
            setLimit(value);
            setError(null);
          }}
        />
        {error && error.field === null ? (
          <p className="flows-error" role="alert">
            {error.text}
          </p>
        ) : null}
      </form>
    </Dialog>
  );
}
