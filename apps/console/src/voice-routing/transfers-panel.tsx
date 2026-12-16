import { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from '@d-contact/i18n/react';
import { Checkbox, SearchField, Select } from '@d-contact/ui-react';
import type { QueueTransfers } from './api.js';
import {
  QueuePanelNotes,
  QueuePanelSave,
  reasonIsValid,
  useQueueCommand,
  type QueuePanelProps,
} from './queue-command.js';
import { useFocusAfterRender } from './use-focus-after-render.js';

type Reach = QueueTransfers['queues'];
interface Choice {
  id: string;
  label: string;
}
const REACH = ['ALL', 'LISTED', 'NONE'] as const;
/** the most the server keeps in one list */
const LIST_MAX = 200;
/** a longer list gets a search field */
const SEARCH_FROM = 9;

const valueOf = (draft: QueueTransfers): QueueTransfers => ({
  queues: draft.queues,
  queueIds: draft.queues === 'LISTED' ? [...draft.queueIds].sort() : [],
  agents: draft.agents,
  teamIds: draft.agents === 'LISTED' ? [...draft.teamIds].sort() : [],
});
const same = (left: QueueTransfers, right: QueueTransfers) =>
  JSON.stringify(valueOf(left)) === JSON.stringify(valueOf(right));

/** T6 (#1267): where the Agents of one managed queue may transfer its calls to. */
export function TransfersPanel({
  transfers,
  teams,
  ...panel
}: QueuePanelProps & { transfers: QueueTransfers; teams: { id: string; name: string }[] }) {
  const { t } = useTranslation('voiceRouting');
  const headingId = useId();
  const [draft, setDraft] = useState(transfers);
  const [reason, setReason] = useState('');
  const [attempted, setAttempted] = useState(false);
  const [kept, setKept] = useState(false);
  const form = useRef<HTMLElement>(null);
  const focusLater = useFocusAfterRender();
  const command = useQueueCommand({
    ...panel,
    panel: 'transfers',
    onSaved(result, from) {
      setReason('');
      setAttempted(false);
      setKept(false);
      if (result.transfers) setDraft(result.transfers);
      panel.onSaved(result, from);
    },
  });
  const { queues, saving, locked, readOnly } = command;

  // values saved elsewhere replace an untouched form; what the Admin chose stays, with a note that says so
  const base = useRef(transfers);
  useEffect(() => {
    const before = base.current;
    if (same(before, transfers)) return;
    base.current = transfers;
    if (same(draft, before) || same(draft, transfers)) {
      setDraft(transfers);
      setKept(false);
    } else setKept(true);
    // runs when other values arrive, with the draft of that moment
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [transfers]);

  const change = (next: Partial<QueueTransfers>) => {
    setDraft((current) => ({ ...current, ...next }));
    command.touched();
  };
  const queueProblem = problemOf(draft.queues, draft.queueIds);
  const teamProblem = problemOf(draft.agents, draft.teamIds);

  function save() {
    setAttempted(true);
    if (queueProblem || teamProblem || !reasonIsValid(reason)) {
      focusLater(() =>
        firstOf(form.current, [
          '.vr-choices[data-invalid] input:not([type="search"])',
          '.vr-choices[data-invalid] input',
          // a list with nothing in it: the way itself has to change
          '.vr-targets:has(.vr-choices[data-invalid]) button',
          '[data-invalid] input',
        ]),
      );
      return;
    }
    command.save(reason, { transfers: valueOf(draft) });
  }

  const others = (queues ?? [])
    .filter((item) => item.id !== panel.queue.id && !item.legacy && item.voiceConfigVersion === 1)
    .map((item) => ({
      id: item.id,
      label: item.isActive ? item.name : t('distribution.backupInactive', { name: item.name }),
    }));

  return (
    <section
      ref={form}
      className="vr-distribution"
      aria-labelledby={headingId}
      aria-busy={saving || (!command.access && !command.loadFailed)}
    >
      <h3 ref={command.heading} id={headingId} tabIndex={-1}>
        {t('transfers.title')}
      </h3>
      <p className="vr-hint">{t('transfers.scope')}</p>
      <QueuePanelNotes
        command={command}
        kept={kept}
        onUseSaved={() => {
          setDraft(transfers);
          setKept(false);
        }}
      />
      <Targets
        words="queues"
        reach={draft.queues}
        onReach={(queues) => change({ queues })}
        choices={queues && others}
        saved={transfers.queueIds}
        chosen={draft.queueIds}
        onChosen={(queueIds) => change({ queueIds })}
        problem={attempted ? queueProblem : undefined}
        readOnly={readOnly}
        locked={locked}
        loadFailed={command.loadFailed}
      />
      <Targets
        words="agents"
        reach={draft.agents}
        onReach={(agents) => change({ agents })}
        choices={teams.map((team) => ({ id: team.id, label: team.name }))}
        saved={transfers.teamIds}
        chosen={draft.teamIds}
        onChosen={(teamIds) => change({ teamIds })}
        problem={attempted ? teamProblem : undefined}
        readOnly={readOnly}
        locked={locked}
        loadFailed={command.loadFailed}
      />
      <div role="status">
        {draft.queues === 'NONE' && draft.agents === 'NONE' ? (
          <p className="vr-note">{t('transfers.closed')}</p>
        ) : null}
      </div>
      <QueuePanelSave
        command={command}
        reason={reason}
        onReason={setReason}
        reasonMissing={attempted && !reasonIsValid(reason)}
        dirty={!same(draft, transfers)}
        onSave={save}
        saveLabel={t('transfers.save')}
        savedLabel={t('transfers.saved')}
        hint={t('hours.busy')}
        errors="transfers.errors"
      />
    </section>
  );
}

/** The first match of the first selector that has one; a selector list would answer in document order. */
function firstOf(root: HTMLElement | null, selectors: string[]): HTMLElement | null {
  for (const selector of selectors) {
    const found = root?.querySelector<HTMLElement>(selector);
    if (found) return found;
  }
  return null;
}

function problemOf(reach: Reach, chosen: string[]): 'empty' | 'tooMany' | undefined {
  if (reach !== 'LISTED') return undefined;
  return !chosen.length ? 'empty' : chosen.length > LIST_MAX ? 'tooMany' : undefined;
}

/** One of the two ways to transfer: whether it is open, and to which queues or teams. */
function Targets({
  words,
  reach,
  onReach,
  choices,
  saved,
  chosen,
  onChosen,
  problem,
  readOnly,
  locked,
  loadFailed,
}: {
  words: 'queues' | 'agents';
  reach: Reach;
  onReach(reach: Reach): void;
  /** absent while the list is loading */
  choices: Choice[] | undefined;
  /** the list as it was last saved */
  saved: string[];
  chosen: string[];
  onChosen(ids: string[]): void;
  problem: 'empty' | 'tooMany' | undefined;
  readOnly: boolean;
  locked: boolean;
  loadFailed: boolean;
}) {
  const { t } = useTranslation('voiceRouting');
  const [query, setQuery] = useState('');
  const errorId = useId();
  const known = new Set(choices?.map((choice) => choice.id));
  // saved, but not in the list this person sees: it stays until it is taken out on purpose, and its row until that
  // is saved, so the keyboard keeps its place and the choice can be taken back
  const hidden = [...new Set([...saved, ...chosen])].filter((id) => !known.has(id));
  const rows = [
    ...hidden.map((id) => ({ id, label: t(`transfers.${words}.hidden`, { id: id.slice(0, 8) }) })),
    ...(choices ?? []),
  ];
  // what is saved comes first; a row does not move while it is being ticked
  const all = [
    ...rows.filter((choice) => saved.includes(choice.id)),
    ...rows.filter((choice) => !saved.includes(choice.id)),
  ];
  const wanted = query.trim().toLocaleLowerCase();
  const shown = all.filter((choice) => choice.label.toLocaleLowerCase().includes(wanted));
  const listed = reach === 'LISTED';
  const nothing = !!choices && !all.length;
  return (
    <fieldset className="vr-group vr-targets">
      <legend>{t(`transfers.${words}.group`)}</legend>
      {readOnly ? (
        <dl className="vr-reading vr-readings">
          <dt>{t(`transfers.${words}.label`)}</dt>
          <dd>{t(`transfers.${words}.${reach}`)}</dd>
          {listed && choices ? (
            <>
              <dt>{t(`transfers.${words}.list`)}</dt>
              <dd>
                {all
                  .filter((choice) => chosen.includes(choice.id))
                  .map((choice) => choice.label)
                  .join('\n')}
              </dd>
            </>
          ) : null}
        </dl>
      ) : (
        <Select
          label={t(`transfers.${words}.label`)}
          description={t(
            `transfers.${words}.${reach === 'NONE' ? 'hintNone' : nothing ? 'none' : 'hint'}`,
          )}
          selectedKey={reach}
          onSelectionChange={(key) => onReach(REACH.find((value) => value === key) ?? 'ALL')}
          isDisabled={locked}
          options={REACH.map((value) => ({
            id: value,
            label: t(`transfers.${words}.${value}`),
            isDisabled: value === 'LISTED' && nothing && !listed,
          }))}
        />
      )}
      {!listed || readOnly ? null : !choices ? (
        loadFailed ? null : (
          <p className="vr-hint">{t('loading')}</p>
        )
      ) : (
        <div
          role="group"
          aria-label={t(`transfers.${words}.list`)}
          aria-describedby={problem ? errorId : undefined}
          className="vr-choices"
          data-invalid={problem ? '' : undefined}
        >
          <p className="vr-hint" role="status">
            {t(`transfers.${words}.count`, { count: chosen.length })}
          </p>
          <p className="vr-hint">{t(`transfers.${words}.listHint`)}</p>
          {all.length >= SEARCH_FROM ? (
            <SearchField
              aria-label={t(`transfers.${words}.search`)}
              placeholder={t(`transfers.${words}.search`)}
              value={query}
              onChange={setQuery}
              aria-describedby={problem ? errorId : undefined}
            />
          ) : null}
          {shown.length ? (
            <div className="vr-choice-list">
              {shown.map((choice) => (
                <Checkbox
                  key={choice.id}
                  isSelected={chosen.includes(choice.id)}
                  isDisabled={locked}
                  onChange={(selected) =>
                    onChosen(
                      selected
                        ? [...chosen, choice.id]
                        : chosen.filter((other) => other !== choice.id),
                    )
                  }
                >
                  <span className="vr-choice-name">{choice.label}</span>
                </Checkbox>
              ))}
            </div>
          ) : null}
          <p role="status" className="vr-hint">
            {all.length && !shown.length ? t('transfers.noMatch') : ''}
          </p>
          {problem ? (
            <p id={errorId} role="alert" className="vr-error">
              {t(`transfers.${words}.${problem}`, { max: LIST_MAX })}
            </p>
          ) : null}
        </div>
      )}
    </fieldset>
  );
}
