/**
 * #1248: settings of the steps of a voice flow — the files a caller hears, the keys a caller presses and
 * what happens while the caller waits in the queue.
 */
import { useContext, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from '@d-contact/i18n/react';
import {
  DTMF_KEYS,
  FLOW_LANGUAGES,
  FLOW_LIMITS,
  type DtmfKey,
  type FlowLanguage,
  type FlowStepNode,
  type FlowVariableDeclaration,
  type LocalizedAudio,
  type VoiceCollectConfig,
  type VoiceMenuOption,
  type VoiceQueueWaiting,
} from '@d-contact/flow-engine';
import { Badge, Button, Select, Switch, TextField, toastQueue } from '@d-contact/ui-react';
import { Group, NONE, NumberField, ReadOnly, nextPortId } from './fields.js';
import { defaultNode, type FlowCommand } from './model.js';
import { promptDuration } from './prompt-audio.js';
import { usePromptLibrary } from './prompt-library.js';

type Change = { value: LocalizedAudio; onChange: (value: LocalizedAudio) => void };
type OptionalChange = {
  optional: true;
  value: LocalizedAudio | undefined;
  onChange: (value: LocalizedAudio | undefined) => void;
};

/**
 * Moving or removing a row takes the pressed button away or disables it. This puts focus on the first of the
 * selectors that can take it once the new list is drawn, so a keyboard user stays where they were.
 */
function useFocusAfter<T extends HTMLElement>() {
  const root = useRef<T>(null);
  const wanted = useRef<readonly string[] | null>(null);
  useLayoutEffect(() => {
    if (!wanted.current) return;
    const selectors = wanted.current;
    wanted.current = null;
    for (const selector of selectors) {
      const target = root.current?.querySelector<HTMLElement>(`${selector} button:not(:disabled)`);
      if (target) return target.focus();
    }
  });
  return { root, focusAfter: (...selectors: string[]) => (wanted.current = selectors) };
}

/** The files of one prompt: an ordered list per language. */
export function AudioFields(
  props: { title: string; description?: string } & (
    (Change & { optional?: false }) | OptionalChange
  ),
) {
  const { t } = useTranslation('flows');
  const library = usePromptLibrary();
  const readOnly = useContext(ReadOnly);
  const value = props.value ?? {};
  const set = (language: FlowLanguage, clips: readonly string[]) => {
    const { [language]: _, ...rest } = value;
    const next: LocalizedAudio = clips.length ? { ...rest, [language]: clips } : rest;
    if (props.optional) props.onChange(next.th?.length || next.en?.length ? next : undefined);
    else props.onChange(next);
  };
  const has = (language: FlowLanguage) => (value[language]?.length ?? 0) > 0;
  return (
    <Group title={props.title}>
      {props.description ? <p className="flows-muted">{props.description}</p> : null}
      {!props.optional && !readOnly && !has('th') && !has('en') ? (
        <p className="flows-error">{t('voice.audioRequired')}</p>
      ) : null}
      {library.status === 'error' ? (
        <div className="flows-banner flows-banner-critical" role="alert">
          <span>{t('prompts.loadFailed')}</span>
          <Button size="sm" onPress={library.retry}>
            {t('error.retry')}
          </Button>
        </div>
      ) : null}
      {FLOW_LANGUAGES.map((language) => (
        <Clips
          key={language}
          title={props.title}
          language={language}
          clips={value[language] ?? []}
          note={
            !has(language) && has(language === 'th' ? 'en' : 'th')
              ? t(`voice.otherLanguage.${language}`)
              : undefined
          }
          onChange={(clips) => set(language, clips)}
        />
      ))}
      {library.status === 'ready' && library.prompts.length === 0 && !readOnly ? (
        <p className="flows-muted">{t('voice.noFiles')}</p>
      ) : null}
    </Group>
  );
}

function Clips({
  title,
  language,
  clips,
  note,
  onChange,
}: {
  title: string;
  language: FlowLanguage;
  clips: readonly string[];
  note?: string;
  onChange: (clips: readonly string[]) => void;
}) {
  const { t } = useTranslation('flows');
  const library = usePromptLibrary();
  const readOnly = useContext(ReadOnly);
  const id = useId();
  const { active, play, stop } = library.player;
  const { root, focusAfter } = useFocusAfter<HTMLDivElement>();
  const [moved, setMoved] = useState('');
  // what plays belongs to a place in this list: it stops when the list changes or leaves the screen
  const playingHere = useRef(false);
  playingHere.current = active?.id.startsWith(`${id}-`) ?? false;
  const stopHere = () => {
    if (playingHere.current) stop();
  };
  useEffect(
    () => () => {
      if (playingHere.current) stop();
    },
    [stop],
  );
  const move = (index: number, by: 1 | -1, name: string) => {
    stopHere();
    const row = `[data-clip="${index + by}"]`;
    const [up, down] = [`${row} [data-move="up"]`, `${row} [data-move="down"]`];
    focusAfter(...(by < 0 ? [up, down] : [down, up]));
    setMoved(t('voice.movedTo', { name, position: index + by + 1 }));
    const next = [...clips];
    const [item] = next.splice(index, 1);
    next.splice(index + by, 0, item!);
    onChange(next);
  };
  const languageName = t(`prompts.languages.${language}`);
  const listen = (key: string, name: string, ids: readonly string[], label: string) => {
    const playing = active?.id === key;
    return (
      <Button
        size="sm"
        variant="ghost"
        aria-label={playing ? t('prompts.stopNamed', { name }) : t('prompts.playNamed', { name })}
        onPress={() => (playing ? stop() : play(key, ids))}
      >
        {playing ? t('prompts.stop') : label}
      </Button>
    );
  };
  // files of this language first; another language is allowed (music, for example) and named as such
  const choices = [
    ...library.prompts.filter((prompt) => prompt.language === language),
    ...library.prompts.filter((prompt) => prompt.language !== language),
  ].map((prompt) => ({
    id: prompt.id,
    label: `${prompt.name} · ${promptDuration(prompt.durationMs)}${
      prompt.language === language ? '' : ` · ${t(`prompts.languages.${prompt.language}`)}`
    }`,
  }));
  return (
    <div ref={root} className="flow-clips" role="group" aria-label={`${title} · ${languageName}`}>
      <p className="flows-visually-hidden" aria-live="polite">
        {moved}
      </p>
      <div className="flow-clips-head">
        <span className="flow-option-title">{languageName}</span>
        {clips.length > 1
          ? listen(`${id}-all`, `${title} · ${languageName}`, clips, t('voice.playAll'))
          : null}
      </div>
      {clips.length ? (
        <ol className="flow-clip-list">
          {clips.map((clip, index) => {
            const prompt = library.find(clip);
            const name = library.name(clip);
            return (
              <li key={`${clip}-${index}`} className="flow-clip" data-clip={index}>
                <span className="flow-clip-name">
                  {!prompt && library.status === 'ready' ? (
                    <Badge tone="critical">{name}</Badge>
                  ) : (
                    name
                  )}
                  {prompt ? (
                    <span className="flows-muted"> {promptDuration(prompt.durationMs)}</span>
                  ) : null}
                </span>
                <span className="flow-option-actions">
                  {prompt ? listen(`${id}-${index}`, name, [clip], t('prompts.play')) : null}
                  {!readOnly && clips.length > 1 ? (
                    <>
                      <span data-move="up">
                        <Button
                          size="sm"
                          variant="ghost"
                          isDisabled={index === 0}
                          aria-label={t('voice.moveUpNamed', { name })}
                          onPress={() => move(index, -1, name)}
                        >
                          ↑
                        </Button>
                      </span>
                      <span data-move="down">
                        <Button
                          size="sm"
                          variant="ghost"
                          isDisabled={index === clips.length - 1}
                          aria-label={t('voice.moveDownNamed', { name })}
                          onPress={() => move(index, 1, name)}
                        >
                          ↓
                        </Button>
                      </span>
                    </>
                  ) : null}
                  {!readOnly ? (
                    <span data-remove>
                      <Button
                        size="sm"
                        variant="ghost"
                        aria-label={t('voice.removeNamed', { name })}
                        onPress={() => {
                          stopHere();
                          focusAfter(
                            `[data-clip="${index}"] [data-remove]`,
                            `[data-clip="${index - 1}"] [data-remove]`,
                            '[data-add]',
                          );
                          onChange(clips.filter((_, i) => i !== index));
                        }}
                      >
                        ×
                      </Button>
                    </span>
                  ) : null}
                </span>
              </li>
            );
          })}
        </ol>
      ) : (
        <p className="flows-muted">{note ?? t('voice.noClips')}</p>
      )}
      {!readOnly && clips.length < FLOW_LIMITS.audioClips && choices.length > 0 ? (
        // it adds to the list, it does not hold a value
        <div data-add>
          <Select
            aria-label={t('voice.addTo', { name: `${title} · ${languageName}` })}
            placeholder={clips.length ? t('voice.addNext') : t('voice.choose')}
            selectedKey={null}
            onSelectionChange={(key) => onChange([...clips, String(key)])}
            options={choices}
          />
        </div>
      ) : null}
    </div>
  );
}

export function VoiceCollectSettings({
  node,
  config,
  variables,
  readOnly,
  connected,
  update,
  onCommand,
}: {
  node: Extract<FlowStepNode, { type: 'COLLECT' }>;
  config: VoiceCollectConfig;
  variables: readonly FlowVariableDeclaration[];
  readOnly: boolean;
  /** exits of this step lead somewhere; another question type has other exits */
  connected: boolean;
  update: (node: FlowStepNode) => void;
  onCommand: (command: FlowCommand) => void;
}) {
  const { t } = useTranslation('flows');
  const set = (next: VoiceCollectConfig) => update({ ...node, config: next });
  // keys are kept as text: a number would lose the zeros in front
  const variableOptions = variables
    .filter((variable) => variable.type === 'string')
    .map((variable) => ({
      id: variable.key,
      label: variable.label ? `${variable.label} (${variable.key})` : variable.key,
    }));
  const switchMode = (mode: string) => {
    if (mode === config.mode) return;
    const fresh = defaultNode('COLLECT', node.nodeId, mode, 'VOICE');
    if (fresh.type !== 'COLLECT') return;
    if (connected)
      toastQueue.add(
        {
          title: t('voice.modeChanged'),
          description: t('voice.modeChangedHelp'),
          tone: 'attention',
        },
        { timeout: 8000 },
      );
    set({
      ...(fresh.config as VoiceCollectConfig),
      audio: config.audio,
      ...(config.retryAudio ? { retryAudio: config.retryAudio } : {}),
      timeoutSec: config.timeoutSec,
      maxAttempts: config.maxAttempts,
      ...(config.interruptible === false ? { interruptible: false } : {}),
    });
  };
  return (
    <>
      <Select
        label={t('voice.mode')}
        selectedKey={config.mode}
        isDisabled={readOnly}
        onSelectionChange={(key) => switchMode(String(key))}
        options={[
          { id: 'MENU', label: t('node.COLLECT_MENU') },
          { id: 'DIGITS', label: t('node.COLLECT_DIGITS') },
        ]}
      />
      <AudioFields
        title={t('voice.question')}
        value={config.audio}
        onChange={(audio) => set({ ...config, audio })}
      />
      {config.mode === 'MENU' ? (
        <MenuOptions
          options={config.options}
          stored={config.assign !== undefined}
          readOnly={readOnly}
          onChange={(options) => set({ ...config, options })}
        />
      ) : (
        <DigitsFields
          config={config}
          variables={variables}
          variableOptions={variableOptions}
          readOnly={readOnly}
          set={set}
          onCommand={onCommand}
        />
      )}
      <AudioFields
        title={t('voice.retry')}
        description={t('voice.retryHelp')}
        optional
        value={config.retryAudio}
        onChange={(retryAudio) => {
          const { retryAudio: _, ...rest } = config;
          set((retryAudio ? { ...rest, retryAudio } : rest) as VoiceCollectConfig);
        }}
      />
      {config.mode === 'MENU' ? (
        <Select
          label={t('settings.assign')}
          selectedKey={config.assign ?? NONE}
          isDisabled={readOnly}
          onSelectionChange={(key) =>
            set({ ...config, assign: key === NONE ? undefined : String(key) })
          }
          options={[{ id: NONE, label: t('settings.assignNone') }, ...variableOptions]}
        />
      ) : null}
      <div className="flows-grid-2">
        <NumberField
          isRequired
          label={t('voice.timeout')}
          description={t('voice.timeoutHelp')}
          value={config.timeoutSec}
          min={FLOW_LIMITS.voiceTimeoutSecMin}
          max={FLOW_LIMITS.voiceTimeoutSecMax}
          onChange={(timeoutSec) => timeoutSec !== undefined && set({ ...config, timeoutSec })}
        />
        <NumberField
          isRequired
          label={t('voice.attempts')}
          description={t('settings.attemptsHelp')}
          value={config.maxAttempts}
          min={1}
          max={FLOW_LIMITS.collectAttemptsMax}
          onChange={(maxAttempts) => maxAttempts !== undefined && set({ ...config, maxAttempts })}
        />
      </div>
      <Switch
        isSelected={config.interruptible !== false}
        isDisabled={readOnly}
        onChange={(on) => {
          const { interruptible: _, ...rest } = config;
          set((on ? rest : { ...rest, interruptible: false }) as VoiceCollectConfig);
        }}
      >
        {t('voice.interruptible')}
      </Switch>
    </>
  );
}

function MenuOptions({
  options,
  stored,
  readOnly,
  onChange,
}: {
  options: readonly VoiceMenuOption[];
  /** the answer goes to a variable, so the value it gets is worth showing */
  stored: boolean;
  readOnly: boolean;
  onChange: (options: VoiceMenuOption[]) => void;
}) {
  const { t } = useTranslation('flows');
  const used = new Set(options.map((option) => option.key));
  const { root, focusAfter } = useFocusAfter<HTMLDivElement>();
  const free = DTMF_KEYS.filter((key) => !used.has(key));
  const replace = (index: number, next: VoiceMenuOption) =>
    onChange(options.map((option, i) => (i === index ? next : option)));
  return (
    <Group title={t('voice.keys')}>
      <div ref={root} className="flow-keys">
        <ol className="flow-options">
          {options.map((option, index) => (
            <li key={option.portId} className="flow-option" data-key={index}>
              <div className="flow-key-row">
                <Select
                  label={t('voice.key')}
                  selectedKey={option.key}
                  isDisabled={readOnly}
                  onSelectionChange={(key) => replace(index, { ...option, key: key as DtmfKey })}
                  options={DTMF_KEYS.filter((key) => key === option.key || !used.has(key)).map(
                    (key) => ({ id: key, label: key }),
                  )}
                />
                <TextField
                  label={t('voice.keyLabel')}
                  value={option.label ?? ''}
                  maxLength={40}
                  isReadOnly={readOnly}
                  onChange={(label) => replace(index, { ...option, label: label || undefined })}
                />
              </div>
              <Select
                label={t('voice.keyLanguage')}
                selectedKey={option.language ?? NONE}
                isDisabled={readOnly}
                onSelectionChange={(key) =>
                  replace(index, {
                    ...option,
                    language: key === NONE ? undefined : (key as FlowLanguage),
                  })
                }
                options={[
                  { id: NONE, label: t('voice.keepLanguage') },
                  ...FLOW_LANGUAGES.map((language) => ({
                    id: language,
                    label: t(`prompts.languages.${language}`),
                  })),
                ]}
              />
              {stored ? (
                <p className="flows-muted">{t('voice.storedValue', { value: option.portId })}</p>
              ) : null}
              {!readOnly ? (
                <div className="flow-option-actions">
                  <Button
                    size="sm"
                    variant="ghost"
                    isDisabled={options.length <= 1}
                    aria-label={t('voice.removeKey', { key: option.key })}
                    onPress={() => {
                      focusAfter(
                        `[data-key="${Math.min(index, options.length - 2)}"] .flow-option-actions`,
                        '[data-add]',
                      );
                      onChange(options.filter((_, i) => i !== index));
                    }}
                  >
                    {t('voice.removeKeyShort')}
                  </Button>
                </div>
              ) : null}
            </li>
          ))}
        </ol>
        {!readOnly && free.length > 0 ? (
          <div data-add>
            <Button
              size="sm"
              onPress={() =>
                onChange([
                  ...options,
                  {
                    portId: nextPortId(
                      options.map((option) => option.portId),
                      'option',
                    ),
                    // menus are usually spoken 1, 2, 3 … 9, 0
                    key: [...'1234567890*#'].find((key) => !used.has(key as DtmfKey)) as DtmfKey,
                  },
                ])
              }
            >
              {t('voice.addKey')}
            </Button>
          </div>
        ) : null}
      </div>
    </Group>
  );
}

function DigitsFields({
  config,
  variables,
  variableOptions,
  readOnly,
  set,
  onCommand,
}: {
  config: Extract<VoiceCollectConfig, { mode: 'DIGITS' }>;
  variables: readonly FlowVariableDeclaration[];
  variableOptions: { id: string; label: string }[];
  readOnly: boolean;
  set: (config: VoiceCollectConfig) => void;
  onCommand: (command: FlowCommand) => void;
}) {
  const { t } = useTranslation('flows');
  const variable = variables.find((candidate) => candidate.key === config.assign);
  return (
    <>
      <Select
        label={t('voice.digitsAssign')}
        placeholder={t('settings.pick')}
        selectedKey={variable ? config.assign : null}
        isDisabled={readOnly || variableOptions.length === 0}
        isInvalid={!variable}
        errorMessage={
          variable
            ? undefined
            : t(variableOptions.length ? 'voice.digitsAssignRequired' : 'voice.noVariables')
        }
        onSelectionChange={(key) => set({ ...config, assign: String(key) })}
        options={variableOptions}
      />
      {variable ? (
        <>
          <Switch
            isSelected={variable.sensitive === true}
            isDisabled={readOnly}
            // the variable carries the flag: masking only this step would still store the number and show it
            onChange={(sensitive) => {
              // a sensitive value is never shown to the agent
              const { sensitive: _, showToAgent, ...rest } = variable;
              onCommand({
                type: 'UPSERT_VARIABLE',
                previousKey: variable.key,
                variable: sensitive
                  ? { ...rest, sensitive: true }
                  : { ...rest, ...(showToAgent ? { showToAgent } : {}) },
              });
            }}
          >
            {t('voice.sensitive')}
          </Switch>
          <p className="flows-muted">{t('voice.sensitiveHelp')}</p>
        </>
      ) : null}
      <div className="flows-grid-2">
        <NumberField
          isRequired
          label={t('voice.minDigits')}
          value={config.minDigits}
          min={1}
          max={FLOW_LIMITS.digitsMax}
          onChange={(minDigits) => minDigits !== undefined && set({ ...config, minDigits })}
        />
        <NumberField
          isRequired
          label={t('voice.maxDigits')}
          value={config.maxDigits}
          min={1}
          max={FLOW_LIMITS.digitsMax}
          onChange={(maxDigits) => maxDigits !== undefined && set({ ...config, maxDigits })}
        />
      </div>
      {config.minDigits > config.maxDigits ? (
        <p className="flows-error" role="alert">
          {t('voice.digitsOrder')}
        </p>
      ) : null}
      <div className="flows-grid-2">
        <Select
          label={t('voice.terminator')}
          selectedKey={config.terminator ?? NONE}
          isDisabled={readOnly}
          onSelectionChange={(key) => {
            const { terminator: _, ...rest } = config;
            set(key === '#' || key === '*' ? { ...rest, terminator: key } : rest);
          }}
          options={[
            { id: '#', label: '#' },
            { id: '*', label: '*' },
            { id: NONE, label: t('settings.none') },
          ]}
        />
        <NumberField
          isRequired
          label={t('voice.interDigit')}
          value={config.interDigitSec}
          min={1}
          max={FLOW_LIMITS.interDigitSecMax}
          onChange={(interDigitSec) =>
            interDigitSec !== undefined && set({ ...config, interDigitSec })
          }
        />
      </div>
    </>
  );
}

export function VoiceWaitingSettings({
  value,
  onChange,
}: {
  value: VoiceQueueWaiting | undefined;
  onChange: (value: VoiceQueueWaiting) => void;
}) {
  const { t } = useTranslation('flows');
  const waiting = value ?? { maxWaitSec: 600 };
  const set = (key: 'audio' | 'timeoutAudio', audio: LocalizedAudio | undefined) => {
    const { [key]: _, ...rest } = waiting;
    onChange(audio ? { ...rest, [key]: audio } : rest);
  };
  return (
    <>
      <NumberField
        isRequired
        label={t('voice.maxWait')}
        description={t('voice.maxWaitHelp')}
        value={value?.maxWaitSec}
        min={FLOW_LIMITS.queueWaitSecMin}
        max={FLOW_LIMITS.queueWaitSecMax}
        onChange={(maxWaitSec) => maxWaitSec !== undefined && onChange({ ...waiting, maxWaitSec })}
      />
      <AudioFields
        title={t('voice.waitingAudio')}
        description={t('voice.waitingAudioHelp')}
        optional
        value={waiting.audio}
        onChange={(audio) => set('audio', audio)}
      />
      <AudioFields
        title={t('voice.timeoutAudio')}
        description={t('voice.timeoutAudioHelp')}
        optional
        value={waiting.timeoutAudio}
        onChange={(audio) => set('timeoutAudio', audio)}
      />
    </>
  );
}
