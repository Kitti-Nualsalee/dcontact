import { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from '@d-contact/i18n/react';
import { Button, Select, TextField } from '@d-contact/ui-react';
import { CatalogApiError, type CatalogApi, type CatalogItem, type Capabilities } from './api.js';
import type { ConfigApi } from './config-api.js';
import {
  COPY_STEPS,
  forgetCopyProgress,
  writeCopyProgress,
  type CopyProgress,
  type CopyStep,
  type NotCopied,
} from './copy-progress.js';
import { refused } from './queue-command.js';
import { useFocusAfterRender } from './use-focus-after-render.js';

type CreateBody = Parameters<CatalogApi['create']>[1];
type SettingsBody = NonNullable<Parameters<ConfigApi['queue']>[1]>;
type SkillsBody = Parameters<ConfigApi['replace']>[2];
type Text = (key: string | string[], options?: Record<string, unknown>) => string;

const NAME_LIMIT = 120;
const REASON = { reasonCode: 'ADMIN_CONFIGURATION' };
const LANGUAGES = ['th-TH', 'en-US'];

/** The name of the copy; a long name of the source is cut, never the part that tells the two apart. */
export function copyName(t: Text, source: string): string {
  const added = Array.from(t('copy.defaultName', { name: '' })).length;
  return t('copy.defaultName', {
    name: Array.from(source)
      .slice(0, NAME_LIMIT - added)
      .join('')
      .trimEnd(),
  });
}

/** `undefined` when nobody knows whether the command arrived */
function codeOf(error: unknown): string | undefined {
  const status = error instanceof Error && 'status' in error ? error.status : undefined;
  if (status === 401) return 'UNAUTHORIZED';
  if (status === 403) return 'FORBIDDEN';
  if (error instanceof CatalogApiError) return refused(error) ? error.code : undefined;
  if (status === 409) return 'REVISION_CONFLICT';
  return status === 400 ? 'VALIDATION_FAILED' : undefined;
}

/**
 * AM2.6: makes a new queue with the settings of another one. It uses the same commands as the tabs, so each part is
 * checked and audited as usual. The copy is inactive, so one that is only half made takes no calls.
 */
export function CopyQueue({
  api,
  config,
  identityKey,
  source,
  resume,
  teams,
  capabilities,
  onRunning,
  onOpen,
  onComplete,
  onClose,
}: {
  api: CatalogApi;
  config: ConfigApi;
  identityKey: string;
  /** the queue to copy; when `resume` is given, the copy itself */
  source: CatalogItem;
  /** continues a copy that was left half made */
  resume?: CopyProgress;
  teams: { id: string; name: string }[];
  capabilities: Capabilities;
  onRunning(running: boolean): void;
  onOpen(copyId: string): void;
  /** a resumed copy now has everything */
  onComplete(): void;
  onClose(): void;
}) {
  const { t: translate } = useTranslation('voiceRouting');
  const t = translate as Text;
  const headingId = useId();
  const focusLater = useFocusAfterRender();
  const [name, setName] = useState(() => copyName(t, source.name));
  const [teamId, setTeamId] = useState(source.teamId ?? '');
  const [attempted, setAttempted] = useState(false);
  const [taken, setTaken] = useState(false);
  const [running, setRunning] = useState<CopyStep>();
  const [failure, setFailure] = useState<{ step: CopyStep; code: string | undefined }>();
  const [copy, setCopy] = useState<CatalogItem | undefined>(resume ? source : undefined);
  const [finished, setFinished] = useState<NotCopied[]>();
  const root = useRef<HTMLElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const alert = useRef<HTMLDivElement>(null);
  const result = useRef<HTMLDivElement>(null);
  const alive = useRef(true);
  // a step whose answer was lost is sent again word for word, so the server answers it instead of doing it twice
  const sent = useRef<{ create?: CreateBody; settings?: SettingsBody; skills?: SkillsBody }>({});
  const made = useRef(copy);
  const progress = useRef(resume);
  const missed = useRef(new Set<NotCopied>(resume?.missed));
  useEffect(() => {
    alive.current = true;
    heading.current?.focus();
    return () => {
      alive.current = false;
    };
  }, []);

  const normalized = name.trim().replace(/\s+/gu, ' ');
  const nameIsValid =
    !!normalized && Array.from(normalized).length <= NAME_LIMIT && !/[\p{Cc}\p{Cf}]/u.test(name);
  const otherTeam = teamId !== source.teamId;
  const canTranscribe = ({ mode, language }: NonNullable<CatalogItem['transcription']>) =>
    mode === 'AUTOMATIC' && !!capabilities.transcription?.ready && LANGUAGES.includes(language);
  // a first command that was sent fixes the name and the team
  const started = !!sent.current.create || !!copy;

  const envelope = async (from: string) => ({
    commandId: crypto.randomUUID(),
    expectedRevision: (await config.queue(made.current!.id)).configRevision!,
    ...REASON,
    reason: t('copy.reason', { name: from }),
  });
  const sourceId = () => progress.current!.sourceId;
  const steps: Record<CopyStep, () => Promise<unknown>> = {
    async create() {
      sent.current.create ??= { commandId: crypto.randomUUID(), name: normalized, teamId };
      made.current = await api.create('queues', sent.current.create);
      progress.current = {
        copyId: made.current.id,
        sourceId: source.id,
        sourceTeamId: source.teamId ?? null,
        done: [],
        missed: [],
      };
      writeCopyProgress(identityKey, progress.current);
      if (alive.current) setCopy(made.current);
    },
    async settings() {
      if (!sent.current.settings) {
        // read again: someone may have changed the queue since this page was opened
        const from = await config.queue(sourceId());
        const { transcription, distribution } = from;
        const transcribes = !!transcription && canTranscribe(transcription);
        if (transcription && transcription.mode !== 'OFF' && !transcribes)
          missed.current.add('transcription');
        sent.current.settings = {
          ...(await envelope(from.name)),
          recordingEnabled: from.recordingEnabled ?? false,
          ...(from.recordingPauseEnabled === undefined
            ? {}
            : { recordingPauseEnabled: from.recordingPauseEnabled }),
          ...(transcription && LANGUAGES.includes(transcription.language)
            ? { transcription: { ...transcription, mode: transcribes ? 'AUTOMATIC' : 'OFF' } }
            : {}),
          ...(distribution
            ? {
                distribution: {
                  ...distribution,
                  // stored by an older API: it never applied, and is refused now
                  ...((distribution.skillRelaxAfterSec ?? 0) >= distribution.maxWaitSec
                    ? { skillRelaxAfterSec: 0 }
                    : {}),
                },
              }
            : {}),
          ...(from.hours ? { hours: from.hours } : {}),
          ...(from.transfers ? { transfers: from.transfers } : {}),
        };
      }
      await config.queue(made.current!.id, sent.current.settings);
    },
    async skills() {
      if (made.current!.teamId !== progress.current!.sourceTeamId) {
        missed.current.add('skills');
        return;
      }
      if (!sent.current.skills) {
        const { items } = await config.skills('queues', sourceId());
        if (!items.length) return;
        sent.current.skills = {
          ...(await envelope((await config.queue(sourceId())).name)),
          items: items.map(({ skillId, minLevel }) => ({ skillId, minLevel })),
        };
      }
      await config.replace('queues', made.current!.id, sent.current.skills);
    },
    async afterWork() {
      const list = await api.dispositions?.list().catch((error: unknown) => {
        // a deployment without dispositions has nothing to copy
        if (error instanceof Error && 'status' in error && error.status === 404) return undefined;
        throw error;
      });
      const from = list?.queues.find((entry) => entry.queueId === sourceId());
      const target = list?.queues.find((entry) => entry.queueId === made.current!.id);
      // never saved, or saved by an attempt whose answer was lost
      if (!list || !from?.updatedAt || !target || target.updatedAt) return;
      const chosen = list.dispositions.find((entry) => entry.id === from.defaultDispositionId);
      // a default that was switched off is refused, and a time limit may need one
      const usable = !from.defaultDispositionId || !!chosen?.enabled;
      if (!usable) missed.current.add('afterWorkDefault');
      await api.dispositions!.saveQueue(target, {
        setId: from.setId,
        required: from.required,
        defaultDispositionId: usable ? from.defaultDispositionId : null,
        ...(from.wrapupLimitSec === undefined
          ? {}
          : { wrapupLimitSec: usable ? from.wrapupLimitSec : null }),
        ...(from.noteTemplate === undefined ? {} : { noteTemplate: from.noteTemplate }),
      });
    },
  };

  function focusName() {
    focusLater(() => root.current?.querySelector('input'));
  }

  async function run() {
    setAttempted(true);
    setTaken(false);
    setFailure(undefined);
    if (!resume && (!nameIsValid || !teamId)) return focusName();
    onRunning(true);
    for (const step of COPY_STEPS) {
      if (step === 'create' ? !!made.current : progress.current!.done.includes(step)) continue;
      setRunning(step);
      try {
        await steps[step]();
      } catch (error) {
        const code = codeOf(error);
        if (code && step !== 'afterWork') delete sent.current[step];
        if (!alive.current) return;
        onRunning(false);
        setRunning(undefined);
        if (step === 'create' && code === 'IDENTITY_CONFLICT') {
          setTaken(true);
          return focusName();
        }
        setFailure({ step, code });
        focusLater(() => alert.current);
        return;
      }
      progress.current = {
        ...progress.current!,
        done: [...progress.current!.done, step],
        missed: [...missed.current],
      };
      writeCopyProgress(identityKey, progress.current);
      // the page was left: what is missing is offered on the page of the copy
      if (!alive.current) return;
    }
    forgetCopyProgress(identityKey, made.current!.id);
    onRunning(false);
    setRunning(undefined);
    setFinished([...missed.current]);
    if (resume) onComplete();
    focusLater(() => result.current);
  }

  if (finished)
    return (
      <div ref={result} className="vr-note vr-copy" role="status" tabIndex={-1}>
        <p>{t('copy.done', { name: copy?.name })}</p>
        {finished.map((part) => (
          <p key={part}>{t(`copy.notCopied.${part}`)}</p>
        ))}
        <div className="vr-actions">
          {resume ? null : (
            <Button variant="primary" onPress={() => onOpen(copy!.id)}>
              {t('copy.openCopy')}
            </Button>
          )}
          <Button onPress={onClose}>{t('copy.close')}</Button>
        </div>
      </div>
    );

  return (
    <section ref={root} className="vr-copy" aria-labelledby={headingId} aria-busy={!!running}>
      <h4 ref={heading} id={headingId} tabIndex={-1}>
        {t(resume ? 'copy.resumeTitle' : 'copy.title')}
      </h4>
      <p className="vr-hint">{t(resume ? 'copy.resumeScope' : 'copy.scope')}</p>
      {resume ? null : (
        <>
          <TextField
            className="vr-wide"
            label={t('copy.name')}
            value={name}
            onChange={(value) => {
              setName(value);
              setTaken(false);
            }}
            isDisabled={!!running || started}
            {...(taken || (attempted && !nameIsValid)
              ? { isInvalid: true, errorMessage: t(taken ? 'copy.nameTaken' : 'copy.nameInvalid') }
              : {})}
          />
          <Select
            className="vr-wide"
            label={t('team')}
            description={otherTeam ? t('copy.otherTeam') : t('copy.sameTeam')}
            selectedKey={teamId || null}
            onSelectionChange={(key) => setTeamId(String(key ?? ''))}
            placeholder={t('chooseTeam')}
            options={teams.map((team) => ({ id: team.id, label: team.name }))}
            isDisabled={!!running || started}
          />
          {source.transcription &&
          source.transcription.mode !== 'OFF' &&
          !canTranscribe(source.transcription) ? (
            <p className="vr-note">{t('copy.notCopied.transcription')}</p>
          ) : null}
        </>
      )}
      <p role="status" className="vr-hint">
        {running ? t(`copy.steps.${running}`) : ''}
      </p>
      {failure ? (
        <div ref={alert} role="alert" tabIndex={-1} className="vr-error">
          <p>
            {t(
              failure.step === 'create' && !failure.code
                ? 'copy.createUnknown'
                : `copy.failed.${failure.step}`,
            )}
          </p>
          {failure.step === 'create' && !failure.code ? null : (
            <p>
              {t([
                `copy.errors.${failure.code}`,
                ...(failure.step === 'create' ? [`errors.${failure.code}`] : []),
                'copy.errors.FAILED',
              ])}
            </p>
          )}
          {copy ? <p>{t('copy.halfMade')}</p> : null}
        </div>
      ) : null}
      <div className="vr-actions">
        <Button variant="primary" onPress={() => void run()} isPending={!!running}>
          {t(started ? 'copy.resume' : 'copy.start')}
        </Button>
        {copy && failure && !resume ? (
          <Button onPress={() => onOpen(copy.id)}>{t('copy.openCopy')}</Button>
        ) : (
          <Button onPress={onClose} isDisabled={!!running}>
            {t(resume ? 'copy.close' : 'copy.cancel')}
          </Button>
        )}
      </div>
    </section>
  );
}
