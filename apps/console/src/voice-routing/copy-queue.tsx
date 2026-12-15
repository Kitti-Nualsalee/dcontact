import { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from '@d-contact/i18n/react';
import { Button, Select, TextField } from '@d-contact/ui-react';
import { CatalogApiError, type CatalogApi, type CatalogItem, type Capabilities } from './api.js';
import type { ConfigApi } from './config-api.js';
import { refused } from './queue-command.js';

const STEPS = ['create', 'settings', 'skills', 'afterWork'] as const;
type Step = (typeof STEPS)[number];
type CreateBody = Parameters<CatalogApi['create']>[1];
type SettingsBody = NonNullable<Parameters<ConfigApi['queue']>[1]>;
type SkillsBody = Parameters<ConfigApi['replace']>[2];

/** What a copy cannot have: the skills belong to a team, and the service may be off here. */
export type NotCopied = 'skills' | 'transcription';

const REASON = { reasonCode: 'ADMIN_CONFIGURATION' };

/**
 * AM2.6: makes a new queue with the settings of this one. It uses the same commands as the tabs, so each part is
 * checked and audited as usual. The copy is inactive, so one that is only half made takes no calls.
 */
export function CopyQueue({
  api,
  config,
  source,
  teams,
  capabilities,
  onDone,
  onClose,
}: {
  api: CatalogApi;
  config: ConfigApi;
  source: CatalogItem;
  teams: { id: string; name: string }[];
  capabilities: Capabilities;
  /** `notCopied` is absent when the Admin opens a copy that is only half made */
  onDone(copy: CatalogItem, notCopied?: NotCopied[]): void;
  onClose(): void;
}) {
  const { t: translate } = useTranslation('voiceRouting');
  const t = translate as (key: string | string[], options?: Record<string, unknown>) => string;
  const headingId = useId();
  const [name, setName] = useState(() =>
    t('copy.defaultName', { name: source.name }).slice(0, 120),
  );
  const [teamId, setTeamId] = useState(source.teamId ?? '');
  const [attempted, setAttempted] = useState(false);
  const [running, setRunning] = useState<Step>();
  const [failure, setFailure] = useState<{ step: Step; code: string }>();
  const [copy, setCopy] = useState<CatalogItem>();
  const heading = useRef<HTMLHeadingElement>(null);
  const alert = useRef<HTMLDivElement>(null);
  const alive = useRef(true);
  // a step whose answer was lost is sent again word for word, so the server answers it instead of doing it twice
  const sent = useRef<{ create?: CreateBody; settings?: SettingsBody; skills?: SkillsBody }>({});
  const made = useRef<CatalogItem | undefined>(undefined);
  const done = useRef(new Set<Step>());
  useEffect(() => {
    alive.current = true;
    heading.current?.focus();
    return () => {
      alive.current = false;
    };
  }, []);

  const normalized = name.trim().replace(/\s+/gu, ' ');
  const nameIsValid =
    !!normalized && Array.from(normalized).length <= 120 && !/[\p{Cc}\p{Cf}]/u.test(name);
  const otherTeam = teamId !== source.teamId;
  // the service is off: the server would refuse the whole step
  const withoutTranscription =
    source.transcription?.mode === 'AUTOMATIC' && !capabilities.transcription?.ready;
  const started = !!sent.current.create || !!copy;

  const envelope = async () => ({
    commandId: crypto.randomUUID(),
    expectedRevision: (await config.queue(made.current!.id)).configRevision!,
    ...REASON,
    reason: t('copy.reason', { name: source.name }),
  });
  const steps: Record<Step, () => Promise<unknown>> = {
    async create() {
      sent.current.create ??= { commandId: crypto.randomUUID(), name: normalized, teamId };
      made.current = await api.create('queues', sent.current.create);
      if (alive.current) setCopy(made.current);
    },
    async settings() {
      sent.current.settings ??= {
        ...(await envelope()),
        recordingEnabled: source.recordingEnabled ?? false,
        ...(source.recordingPauseEnabled === undefined
          ? {}
          : { recordingPauseEnabled: source.recordingPauseEnabled }),
        ...(source.transcription
          ? {
              transcription: {
                ...source.transcription,
                mode:
                  source.transcription.mode === 'AUTOMATIC' && !withoutTranscription
                    ? 'AUTOMATIC'
                    : 'OFF',
              },
            }
          : {}),
        ...(source.distribution ? { distribution: source.distribution } : {}),
        ...(source.hours ? { hours: source.hours } : {}),
      };
      await config.queue(made.current!.id, sent.current.settings);
    },
    async skills() {
      if (otherTeam) return;
      if (!sent.current.skills) {
        const { items } = await config.skills('queues', source.id);
        if (!items.length) return;
        sent.current.skills = {
          ...(await envelope()),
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
      const binding = list?.queues.find((entry) => entry.queueId === source.id);
      const target = list?.queues.find((entry) => entry.queueId === made.current!.id);
      // never saved, or saved by an attempt whose answer was lost
      if (!binding?.updatedAt || !target || target.updatedAt) return;
      await api.dispositions!.saveQueue(target, {
        setId: binding.setId,
        required: binding.required,
        defaultDispositionId: binding.defaultDispositionId,
        ...(binding.wrapupLimitSec === undefined ? {} : { wrapupLimitSec: binding.wrapupLimitSec }),
        ...(binding.noteTemplate === undefined ? {} : { noteTemplate: binding.noteTemplate }),
      });
    },
  };

  async function run() {
    setAttempted(true);
    if (!nameIsValid || !teamId) return;
    setFailure(undefined);
    for (const step of STEPS) {
      if (done.current.has(step)) continue;
      setRunning(step);
      try {
        await steps[step]();
      } catch (error) {
        if (step !== 'afterWork' && refused(error)) delete sent.current[step];
        if (!alive.current) return;
        setRunning(undefined);
        setFailure({ step, code: error instanceof CatalogApiError ? error.code : 'FAILED' });
        window.requestAnimationFrame(() => alert.current?.focus());
        return;
      }
      done.current.add(step);
      if (!alive.current) return;
    }
    setRunning(undefined);
    onDone(made.current!, [
      ...(otherTeam ? (['skills'] as const) : []),
      ...(withoutTranscription ? (['transcription'] as const) : []),
    ]);
  }

  return (
    <section className="vr-copy" aria-labelledby={headingId} aria-busy={!!running}>
      <h4 ref={heading} id={headingId} tabIndex={-1}>
        {t('copy.title')}
      </h4>
      <p className="vr-hint">{t('copy.scope')}</p>
      <TextField
        label={t('copy.name')}
        value={name}
        onChange={setName}
        isDisabled={!!running || started}
        {...(attempted && !nameIsValid
          ? { isInvalid: true, errorMessage: t('copy.nameInvalid') }
          : {})}
      />
      <Select
        label={t('team')}
        description={otherTeam ? t('copy.otherTeam') : t('copy.sameTeam')}
        selectedKey={teamId || null}
        onSelectionChange={(key) => setTeamId(String(key ?? ''))}
        placeholder={t('chooseTeam')}
        options={teams.map((team) => ({ id: team.id, label: team.name }))}
        isDisabled={!!running || started}
      />
      {withoutTranscription ? (
        <p className="vr-warning">{t('copy.notCopied.transcription')}</p>
      ) : null}
      <p role="status" className="vr-hint">
        {running ? t(`copy.steps.${running}`) : ''}
      </p>
      {failure ? (
        <div ref={alert} role="alert" tabIndex={-1} className="vr-error">
          <p>{t(`copy.failed.${failure.step}`)}</p>
          <p>
            {t([`distribution.errors.${failure.code}`, `errors.${failure.code}`, 'errors.FAILED'])}
          </p>
          {copy ? <p>{t('copy.halfMade')}</p> : null}
        </div>
      ) : null}
      <div className="vr-actions">
        <Button variant="primary" onPress={() => void run()} isPending={!!running}>
          {t(failure ? 'copy.resume' : 'copy.start')}
        </Button>
        {copy && failure ? (
          <Button onPress={() => onDone(copy)}>{t('copy.openCopy')}</Button>
        ) : (
          <Button onPress={onClose} isDisabled={!!running}>
            {t('copy.cancel')}
          </Button>
        )}
      </div>
    </section>
  );
}
