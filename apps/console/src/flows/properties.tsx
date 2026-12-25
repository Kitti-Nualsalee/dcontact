/**
 * #1201: the right panel of the Flow editor — Settings and Exits of the selected step.
 * Every change is one reducer command, so the canvas and the outline follow at once and undo covers it.
 * Exits are chosen here only (one dropdown per exit); the outline lists them read-only.
 */
import { useTranslation } from '@d-contact/i18n/react';
import {
  FLOW_LIMITS,
  TRANSFER_NUMBER,
  outputPorts,
  isOptionalPort,
  type ExpressionBranch,
  type FlowDocumentV1,
  type FlowNode,
  type FlowScalar,
  type FlowStepNode,
  CUSTOMER_FIELDS,
  CUSTOMER_FIELD_TYPES,
  type QueueComparison,
  type QueueMetric,
  type QuickReplyOption,
} from '@d-contact/flow-engine';
import {
  Button,
  Select,
  Switch,
  Tab,
  TabList,
  TabPanel,
  Tabs,
  TextField,
} from '@d-contact/ui-react';
import type { FlowEntry, FlowOptions, FlowSubflowOption } from './api.js';
import { defaultNode, edgeFrom, findNode, outlineOrder, type FlowCommand } from './model.js';
import {
  nodeAudio,
  nodeKind,
  nodeName,
  nodeTypeLabel,
  openPorts,
  portLabel,
  unconnectedLabel,
  type FlowT,
} from './labels.js';
import { NodeIcon } from './canvas.js';
import { Group, LocalizedFields, NONE, NumberField, ReadOnly, nextPortId } from './fields.js';
import { AudioFields, VoiceCollectSettings, VoiceWaitingSettings } from './voice-settings.js';
import { ApiSettings, BotSettings } from './automation-settings.js';

const NEW = '__new__';
const END = '__end__';

export type OptionsState =
  { status: 'loading' } | { status: 'error' } | { status: 'ready'; options: FlowOptions };

type StepConfig<T extends FlowStepNode['type']> = Extract<FlowStepNode, { type: T }>['config'];

export function PropertiesPanel({
  document,
  node,
  readOnly,
  options,
  entries,
  problems,
  onCommand,
  onSelect,
  onAddAfter,
  onRetryOptions,
  onOpenHours,
  onOpenPrompts,
}: {
  document: FlowDocumentV1;
  node: FlowNode | null;
  readOnly: boolean;
  options: OptionsState;
  entries: readonly FlowEntry[];
  problems: { nodes: number; errors: number };
  onCommand: (command: FlowCommand) => void;
  onSelect: (nodeId: string) => void;
  onAddAfter: (nodeId: string, portId: string) => void;
  onRetryOptions: () => void;
  onOpenHours: () => void;
  onOpenPrompts: () => void;
}) {
  const { t } = useTranslation('flows');
  if (!node)
    return (
      <aside className="flow-panel flow-panel-right" aria-label={t('panel.settings')}>
        <p className="flow-panel-empty">{t('panel.noSelection')}</p>
        <p className="flows-muted">{`${t('count.steps', { count: problems.nodes })} · ${t('count.errors', { count: problems.errors })}`}</p>
      </aside>
    );
  const open = openPorts(document, node).length;
  const update = (next: FlowStepNode) =>
    onCommand({ type: 'UPDATE_NODE', nodeId: next.nodeId, node: next });
  return (
    <aside className="flow-panel flow-panel-right" aria-label={t('panel.settings')}>
      <header className="flow-panel-head">
        <span className="flow-panel-type">
          <NodeIcon kind={nodeKind(node)} />
          {nodeTypeLabel(t, node)}
        </span>
        {node.type !== 'TRIGGER' ? (
          <>
            <TextField
              label={t('panel.nodeName')}
              value={node.label ?? ''}
              maxLength={80}
              isReadOnly={readOnly}
              onChange={(label) => update({ ...node, label: label || undefined } as FlowStepNode)}
            />
            {!readOnly ? (
              <Button
                size="sm"
                variant="danger"
                onPress={() => onCommand({ type: 'REMOVE_NODE', nodeId: node.nodeId })}
              >
                {t('panel.deleteNode')}
              </Button>
            ) : null}
          </>
        ) : null}
      </header>
      <Tabs defaultSelectedKey="settings" className="flow-panel-tabs">
        <TabList aria-label={nodeName(t, node)}>
          <Tab id="settings">{t('panel.settings')}</Tab>
          <Tab id="exits">
            {open > 0 ? t('panel.exitsOpen', { count: open }) : t('panel.exits')}
          </Tab>
        </TabList>
        <TabPanel id="settings" className="flow-panel-body">
          <ReadOnly.Provider value={readOnly}>
            {/* a disabled fieldset would also stop a viewer from listening to the files of a step */}
            <fieldset disabled={readOnly && nodeAudio(node).length === 0} className="flow-fieldset">
              {options.status === 'error' ? (
                <div className="flows-banner flows-banner-critical" role="alert">
                  <span>{t('settings.optionsFailed')}</span>
                  <Button size="sm" onPress={onRetryOptions}>
                    {t('error.retry')}
                  </Button>
                </div>
              ) : null}
              <NodeSettings
                document={document}
                node={node}
                readOnly={readOnly}
                options={options.status === 'ready' ? options.options : null}
                entries={entries}
                onCommand={onCommand}
                update={update}
                onOpenHours={onOpenHours}
              />
              {!readOnly &&
              document.family === 'VOICE' &&
              ['PLAY', 'COLLECT', 'QUEUE', 'END'].includes(node.type) ? (
                <Button size="sm" variant="ghost" onPress={onOpenPrompts}>
                  {t('voice.manage')}
                </Button>
              ) : null}
            </fieldset>
          </ReadOnly.Provider>
        </TabPanel>
        <TabPanel id="exits" className="flow-panel-body">
          <ExitsTable
            document={document}
            node={node}
            readOnly={readOnly}
            onCommand={onCommand}
            onSelect={onSelect}
            onAddAfter={onAddAfter}
          />
        </TabPanel>
      </Tabs>
    </aside>
  );
}

function ExitsTable({
  document,
  node,
  readOnly,
  onCommand,
  onSelect,
  onAddAfter,
}: {
  document: FlowDocumentV1;
  node: FlowNode;
  readOnly: boolean;
  onCommand: (command: FlowCommand) => void;
  onSelect: (nodeId: string) => void;
  onAddAfter: (nodeId: string, portId: string) => void;
}) {
  const { t, i18n } = useTranslation('flows');
  const ports = outputPorts(node);
  if (ports.length === 0) return <p className="flows-muted">{t('exits.none')}</p>;
  const targets = outlineOrder(document)
    .filter((nodeId) => nodeId !== document.trigger.nodeId)
    .map((nodeId) => findNode(document, nodeId)!);
  const choose = (portId: string, key: string) => {
    if (key === NEW) return onAddAfter(node.nodeId, portId);
    if (key === NONE)
      return onCommand({ type: 'CONNECT', nodeId: node.nodeId, portId, targetId: null });
    if (key === END) {
      const plainEnd = document.nodes.find(
        (candidate) =>
          candidate.type === 'END' &&
          !candidate.config.text?.th &&
          !candidate.config.text?.en &&
          !candidate.config.audio?.th?.length &&
          !candidate.config.audio?.en?.length,
      );
      return plainEnd
        ? onCommand({ type: 'CONNECT', nodeId: node.nodeId, portId, targetId: plainEnd.nodeId })
        : onCommand({ type: 'ADD_NODE', nodeType: 'END', after: { nodeId: node.nodeId, portId } });
    }
    onCommand({ type: 'CONNECT', nodeId: node.nodeId, portId, targetId: key });
  };
  return (
    <ul className="flow-exits">
      {ports.map((portId) => {
        const target = edgeFrom(document, node.nodeId, portId)?.target.nodeId ?? null;
        const label = portLabel(t, node, portId, i18n.language);
        return (
          <li key={portId} className="flow-exit">
            {readOnly ? (
              <>
                <span className="flow-exit-name">{label}</span>
                <span>
                  {target
                    ? nodeName(t, findNode(document, target)!)
                    : unconnectedLabel(t, node, portId)}
                </span>
              </>
            ) : (
              <Select
                label={isOptionalPort(node, portId) ? t('exits.optionalLabel', { label }) : label}
                selectedKey={target ?? NONE}
                isInvalid={!target && !isOptionalPort(node, portId)}
                errorMessage={
                  !target && !isOptionalPort(node, portId) ? t('exits.required') : undefined
                }
                onSelectionChange={(key) => choose(portId, String(key))}
                options={[
                  { id: NEW, label: t('exits.newNode') },
                  { id: END, label: t('exits.endHere') },
                  { id: NONE, label: unconnectedLabel(t, node, portId) },
                  ...targets.map((candidate) => ({
                    id: candidate.nodeId,
                    label: `${nodeName(t, candidate)} · ${nodeTypeLabel(t, candidate)}`,
                  })),
                ]}
              />
            )}
            {target ? (
              <Button size="sm" variant="ghost" onPress={() => onSelect(target)}>
                {t('exits.jump')}
              </Button>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}

function NodeSettings({
  document,
  node,
  readOnly,
  options,
  entries,
  onCommand,
  update,
  onOpenHours,
}: {
  document: FlowDocumentV1;
  node: FlowNode;
  readOnly: boolean;
  options: FlowOptions | null;
  entries: readonly FlowEntry[];
  onCommand: (command: FlowCommand) => void;
  update: (node: FlowStepNode) => void;
  onOpenHours: () => void;
}) {
  const { t } = useTranslation('flows');
  const voice = document.family === 'VOICE';
  const variables = document.variables;
  const variableOptions = variables.map((variable) => ({
    id: variable.key,
    label: variable.label ? `${variable.label} (${variable.key})` : variable.key,
  }));
  const queueOptions = (selected: string | undefined) => {
    const queues = options?.queues ?? [];
    // a call can only wait in a queue that is ready to take calls
    const list = queues
      .filter((queue) => !voice || queue.voice)
      .map((queue) => ({ id: queue.id, label: queue.name }));
    if (!selected || list.some((queue) => queue.id === selected)) return list;
    const unusable = queues.find((queue) => queue.id === selected);
    return [
      ...list,
      {
        id: selected,
        label: unusable
          ? t('settings.queueNoVoice', { name: unusable.name })
          : selected.slice(0, 8),
      },
    ];
  };

  switch (node.type) {
    case 'TRIGGER':
      return (
        <>
          <dl className="flows-facts">
            <dt>{t('settings.family')}</dt>
            <dd>{t(`family.${document.family}`)}</dd>
            <dt>{t('editor.entries.title')}</dt>
            <dd>
              {entries.length === 0
                ? t('editor.entries.none')
                : entries
                    .map((entry) => `${t(`entryKind.${entry.kind}`)} ${entry.name}`)
                    .join(', ')}
            </dd>
          </dl>
          <Select
            label={t('settings.fallback')}
            description={t('settings.fallbackHelp')}
            selectedKey={
              document.nodes.some(
                (candidate) => candidate.nodeId === document.settings.fallbackNodeId,
              )
                ? document.settings.fallbackNodeId
                : null
            }
            isDisabled={readOnly}
            onSelectionChange={(key) => onCommand({ type: 'SET_FALLBACK', nodeId: String(key) })}
            options={document.nodes.map((candidate) => ({
              id: candidate.nodeId,
              label: `${nodeName(t, candidate)} · ${nodeTypeLabel(t, candidate)}`,
            }))}
          />
        </>
      );
    case 'PLAY':
      if (node.config.audio) {
        const config = node.config;
        return (
          <>
            <AudioFields
              title={t('voice.audio')}
              value={config.audio}
              onChange={(audio) => update({ ...node, config: { ...config, audio } })}
            />
            <Switch
              isSelected={config.interruptible ?? false}
              isDisabled={readOnly}
              onChange={(interruptible) =>
                update({
                  ...node,
                  config: { audio: config.audio, ...(interruptible ? { interruptible } : {}) },
                })
              }
            >
              {t('voice.skippable')}
            </Switch>
            <p className="flows-muted">{t('voice.skippableHelp')}</p>
          </>
        );
      }
      return (
        <LocalizedFields
          value={node.config.text}
          labels={[t('settings.textTh'), t('settings.textEn')]}
          onChange={(text) => update({ ...node, config: { text } })}
        />
      );
    case 'END':
      if (voice)
        return (
          <>
            <AudioFields
              title={t('voice.goodbye')}
              value={node.config.audio}
              optional
              onChange={(audio) => update({ ...node, config: audio ? { audio } : {} })}
            />
            <p className="flows-muted">{t('voice.endNote')}</p>
          </>
        );
      return (
        <LocalizedFields
          value={node.config.text}
          labels={[t('settings.closingTh'), t('settings.closingEn')]}
          warnMissingEnglish={false}
          onChange={(text) => update({ ...node, config: text.th || text.en ? { text } : {} })}
        />
      );
    case 'COLLECT':
      if (node.config.mode === 'MENU' || node.config.mode === 'DIGITS')
        return (
          <VoiceCollectSettings
            key={node.config.mode}
            node={node}
            config={node.config}
            variables={variables}
            readOnly={readOnly}
            connected={document.edges.some((edge) => edge.source.nodeId === node.nodeId)}
            update={update}
            onCommand={onCommand}
          />
        );
      return (
        <CollectSettings
          node={node}
          variableOptions={variableOptions}
          readOnly={readOnly}
          update={update}
        />
      );
    case 'CONDITION':
      return (
        <ConditionSettings
          node={node}
          options={options}
          variableOptions={variableOptions}
          queueOptions={queueOptions}
          readOnly={readOnly}
          update={update}
          onOpenHours={onOpenHours}
        />
      );
    case 'SETVAR':
      return <SetvarSettings node={node} variableOptions={variableOptions} update={update} />;
    case 'BOT':
      return (
        <BotSettings
          document={document}
          node={node}
          options={options}
          variableOptions={variableOptions}
          update={update}
        />
      );
    case 'CALLBACK':
      return (
        <Group title={t('settings.callback.title')}>
          <p className="flows-muted">{t('settings.callback.help')}</p>
          <Select
            label={t('settings.callback.queue')}
            description={t('settings.callback.queueHelp')}
            placeholder={t('settings.pick')}
            selectedKey={node.config.queueId || null}
            isDisabled={readOnly || !options}
            isRequired
            onSelectionChange={(key) =>
              update({ ...node, config: { ...node.config, queueId: String(key) } })
            }
            options={queueOptions(node.config.queueId)}
          />
          <p className="flows-muted">{t('settings.callback.note')}</p>
        </Group>
      );
    case 'VOICEMAIL': {
      const config = node.config;
      return (
        <Group title={t('settings.voicemail.title')}>
          <p className="flows-muted">{t('settings.voicemail.help')}</p>
          <AudioFields
            title={t('settings.voicemail.prompt')}
            description={t('settings.voicemail.promptHelp')}
            value={config.audio}
            optional
            onChange={(audio) =>
              update({
                ...node,
                config: {
                  maxSec: config.maxSec,
                  queueId: config.queueId,
                  ...(audio ? { audio } : {}),
                },
              })
            }
          />
          <NumberField
            isRequired
            label={t('settings.voicemail.maxSec')}
            description={t('settings.voicemail.maxSecHelp', {
              min: FLOW_LIMITS.voicemailSecMin,
              max: FLOW_LIMITS.voicemailSecMax,
            })}
            value={config.maxSec}
            min={FLOW_LIMITS.voicemailSecMin}
            max={FLOW_LIMITS.voicemailSecMax}
            onChange={(maxSec) =>
              maxSec !== undefined && update({ ...node, config: { ...config, maxSec } })
            }
          />
          <Select
            label={t('settings.voicemail.queue')}
            description={t('settings.voicemail.queueHelp')}
            placeholder={t('settings.pick')}
            selectedKey={config.queueId || null}
            isDisabled={readOnly || !options}
            isRequired
            onSelectionChange={(key) =>
              update({ ...node, config: { ...config, queueId: String(key) } })
            }
            options={queueOptions(config.queueId)}
          />
          <p className="flows-muted">{t('settings.voicemail.note')}</p>
        </Group>
      );
    }
    case 'SUBFLOW':
      return (
        <SubflowSettings
          node={node}
          family={document.family}
          variables={variables}
          subflows={options?.subflows}
          readOnly={readOnly}
          update={update}
        />
      );
    case 'TRANSFER': {
      const config = node.config;
      // spaces, dashes, dots and brackets the Admin types are left out; the rest must be a number an outside call may dial
      const numberError =
        config.number && !TRANSFER_NUMBER.test(config.number)
          ? t('settings.transfer.numberInvalid')
          : undefined;
      return (
        <Group title={t('settings.transfer.title')}>
          <p className="flows-muted">{t('settings.transfer.help')}</p>
          <TextField
            label={t('settings.transfer.number')}
            description={t('settings.transfer.numberHelp')}
            value={config.number}
            isRequired
            isReadOnly={readOnly}
            inputMode="tel"
            maxLength={24}
            isInvalid={numberError !== undefined}
            errorMessage={numberError}
            onChange={(value) =>
              update({ ...node, config: { ...config, number: value.replace(/[\s().-]/g, '') } })
            }
          />
          <AudioFields
            title={t('settings.transfer.prompt')}
            description={t('settings.transfer.promptHelp')}
            value={config.audio}
            optional
            onChange={(audio) =>
              update({
                ...node,
                config: {
                  number: config.number,
                  ringSec: config.ringSec,
                  ...(audio ? { audio } : {}),
                },
              })
            }
          />
          <NumberField
            isRequired
            label={t('settings.transfer.ringSec')}
            description={t('settings.transfer.ringSecHelp', {
              min: FLOW_LIMITS.transferRingSecMin,
              max: FLOW_LIMITS.transferRingSecMax,
            })}
            value={config.ringSec}
            min={FLOW_LIMITS.transferRingSecMin}
            max={FLOW_LIMITS.transferRingSecMax}
            onChange={(ringSec) =>
              ringSec !== undefined && update({ ...node, config: { ...config, ringSec } })
            }
          />
          <p className="flows-muted">{t('settings.transfer.note')}</p>
        </Group>
      );
    }
    case 'IDENTIFY':
      return (
        <IdentifySettings
          node={node}
          variables={variables}
          voice={voice}
          readOnly={readOnly}
          update={update}
        />
      );
    case 'SURVEY':
      return (
        <SurveySettings
          node={node}
          variables={variables}
          voice={voice}
          readOnly={readOnly}
          update={update}
        />
      );
    case 'LOOKUP':
      return (
        <LookupSettings
          node={node}
          variables={variables}
          tables={options?.dataTables}
          readOnly={readOnly}
          update={update}
        />
      );
    case 'API':
      return (
        <ApiSettings
          document={document}
          node={node}
          options={options}
          variableOptions={variableOptions}
          update={update}
        />
      );
    case 'QUEUE': {
      const config = node.config;
      const fromVar = 'var' in config.queue;
      const set = (next: Partial<StepConfig<'QUEUE'>>) =>
        update({ ...node, config: { ...config, ...next } });
      return (
        <>
          <Select
            label={t('settings.queueSource')}
            selectedKey={fromVar ? 'var' : 'value'}
            isDisabled={readOnly}
            onSelectionChange={(key) =>
              set({ queue: key === 'var' ? { var: variables[0]?.key ?? '' } : { value: '' } })
            }
            options={[
              { id: 'value', label: t('settings.queueFixed') },
              { id: 'var', label: t('settings.queueVar'), isDisabled: variables.length === 0 },
            ]}
          />
          {'var' in config.queue ? (
            <Select
              label={t('settings.queueVarName')}
              selectedKey={config.queue.var || null}
              isDisabled={readOnly}
              onSelectionChange={(key) => set({ queue: { var: String(key) } })}
              options={variableOptions}
            />
          ) : (
            <Select
              label={t('settings.queue')}
              placeholder={t('settings.pick')}
              selectedKey={config.queue.value || null}
              isDisabled={readOnly || !options}
              onSelectionChange={(key) => set({ queue: { value: String(key) } })}
              options={queueOptions(config.queue.value)}
            />
          )}
          <Select
            label={t('settings.fallbackQueue')}
            selectedKey={config.fallbackQueueId ?? NONE}
            isDisabled={readOnly || !options}
            onSelectionChange={(key) =>
              set({ fallbackQueueId: key === NONE ? undefined : String(key) })
            }
            options={[
              { id: NONE, label: t('settings.none') },
              ...queueOptions(config.fallbackQueueId),
            ]}
          />
          {voice ? (
            <VoiceWaitingSettings value={config.waiting} onChange={(waiting) => set({ waiting })} />
          ) : (
            <NumberField
              label={t('settings.priority')}
              value={
                config.priority && 'value' in config.priority ? config.priority.value : undefined
              }
              min={0}
              max={100}
              onChange={(value) => set({ priority: value === undefined ? undefined : { value } })}
            />
          )}
          <p className="flows-muted">{t(voice ? 'voice.queueNote' : 'settings.queueNote')}</p>
        </>
      );
    }
  }
}

function CollectSettings({
  node,
  variableOptions,
  readOnly,
  update,
}: {
  node: Extract<FlowStepNode, { type: 'COLLECT' }>;
  variableOptions: { id: string; label: string }[];
  readOnly: boolean;
  update: (node: FlowStepNode) => void;
}) {
  const { t } = useTranslation('flows');
  const config = node.config;
  // keys on a call have their own form (voice-settings)
  if (config.mode === 'MENU' || config.mode === 'DIGITS') return null;
  const common = {
    prompt: config.prompt,
    retryPrompt: config.retryPrompt,
    timeoutSec: config.timeoutSec,
    maxAttempts: config.maxAttempts,
  };
  const switchMode = (mode: string) => {
    if (mode === config.mode) return;
    const fresh = defaultNode('COLLECT', node.nodeId);
    if (fresh.type !== 'COLLECT' || fresh.config.mode !== 'QUICK_REPLY') return;
    update(
      mode === 'TEXT'
        ? {
            ...node,
            config: { mode: 'TEXT', ...common, assign: variableOptions[0]?.id ?? '' },
          }
        : { ...node, config: { ...fresh.config, ...common } },
    );
  };
  return (
    <>
      <Select
        label={t('settings.mode')}
        selectedKey={config.mode}
        isDisabled={readOnly}
        onSelectionChange={(key) => switchMode(String(key))}
        options={[
          { id: 'QUICK_REPLY', label: t('settings.modeQuick') },
          { id: 'TEXT', label: t('settings.modeText') },
        ]}
      />
      <LocalizedFields
        value={config.prompt}
        labels={[t('settings.promptTh'), t('settings.promptEn')]}
        onChange={(prompt) => update({ ...node, config: { ...config, prompt } })}
      />
      {config.mode === 'QUICK_REPLY' ? (
        <QuickReplyOptions
          options={config.options}
          readOnly={readOnly}
          onChange={(options) => update({ ...node, config: { ...config, options } })}
        />
      ) : null}
      <LocalizedFields
        value={config.retryPrompt}
        labels={[t('settings.retryTh'), t('settings.retryEn')]}
        warnMissingEnglish={false}
        onChange={(retryPrompt) =>
          update({
            ...node,
            config: {
              ...config,
              retryPrompt: retryPrompt.th || retryPrompt.en ? retryPrompt : undefined,
            },
          } as FlowStepNode)
        }
      />
      {config.mode === 'QUICK_REPLY' ? (
        <Select
          label={t('settings.assign')}
          selectedKey={config.assign ?? NONE}
          isDisabled={readOnly}
          onSelectionChange={(key) =>
            update({
              ...node,
              config: { ...config, assign: key === NONE ? undefined : String(key) },
            })
          }
          options={[{ id: NONE, label: t('settings.assignNone') }, ...variableOptions]}
        />
      ) : (
        <>
          <Select
            label={t('settings.assign')}
            selectedKey={config.assign || null}
            isDisabled={readOnly}
            isInvalid={!config.assign}
            onSelectionChange={(key) =>
              update({ ...node, config: { ...config, assign: String(key) } })
            }
            options={variableOptions}
          />
          <div className="flows-grid-2">
            <NumberField
              isRequired
              label={t('settings.minLength')}
              value={config.minLength}
              min={0}
              max={FLOW_LIMITS.textLength}
              onChange={(minLength) => update({ ...node, config: { ...config, minLength } })}
            />
            <NumberField
              isRequired
              label={t('settings.maxLength')}
              value={config.maxLength}
              min={1}
              max={FLOW_LIMITS.textLength}
              onChange={(maxLength) => update({ ...node, config: { ...config, maxLength } })}
            />
          </div>
          <Switch
            isSelected={config.mask ?? false}
            isDisabled={readOnly}
            onChange={(mask) => update({ ...node, config: { ...config, mask: mask || undefined } })}
          >
            {t('settings.mask')}
          </Switch>
        </>
      )}
      <div className="flows-grid-2">
        <NumberField
          isRequired
          label={t('settings.timeout')}
          description={t('settings.timeoutHelp')}
          value={config.timeoutSec}
          min={FLOW_LIMITS.collectTimeoutSecMin}
          max={FLOW_LIMITS.collectTimeoutSecMax}
          onChange={(timeoutSec) =>
            timeoutSec !== undefined && update({ ...node, config: { ...config, timeoutSec } })
          }
        />
        <NumberField
          isRequired
          label={t('settings.attempts')}
          description={t('settings.attemptsHelp')}
          value={config.maxAttempts}
          min={1}
          max={FLOW_LIMITS.collectAttemptsMax}
          onChange={(maxAttempts) =>
            maxAttempts !== undefined && update({ ...node, config: { ...config, maxAttempts } })
          }
        />
      </div>
    </>
  );
}

function QuickReplyOptions({
  options,
  readOnly,
  onChange,
}: {
  options: readonly QuickReplyOption[];
  readOnly: boolean;
  onChange: (options: QuickReplyOption[]) => void;
}) {
  const { t } = useTranslation('flows');
  const move = (index: number, by: number) => {
    const next = [...options];
    const [item] = next.splice(index, 1);
    next.splice(index + by, 0, item!);
    onChange(next);
  };
  return (
    <Group title={t('settings.options')}>
      <ol className="flow-options">
        {options.map((option, index) => (
          <li key={option.portId} className="flow-option">
            <span className="flow-option-title">{t('settings.optionN', { index: index + 1 })}</span>
            <div className="flows-grid-2">
              <TextField
                label={t('settings.optionLabelTh')}
                value={option.label.th ?? ''}
                maxLength={FLOW_LIMITS.quickReplyLabelLength}
                onChange={(th) =>
                  onChange(
                    options.map((o, i) => (i === index ? { ...o, label: { ...o.label, th } } : o)),
                  )
                }
              />
              <TextField
                label={t('settings.optionLabelEn')}
                value={option.label.en ?? ''}
                maxLength={FLOW_LIMITS.quickReplyLabelLength}
                onChange={(en) =>
                  onChange(
                    options.map((o, i) => (i === index ? { ...o, label: { ...o.label, en } } : o)),
                  )
                }
              />
            </div>
            <TextField
              label={t('settings.optionSynonyms')}
              value={(option.synonyms ?? []).join(', ')}
              onChange={(text) => {
                const synonyms = text
                  .split(',')
                  .map((word) => word.trim())
                  .filter(Boolean);
                onChange(
                  options.map((o, i) =>
                    i === index ? { ...o, synonyms: synonyms.length ? synonyms : undefined } : o,
                  ),
                );
              }}
            />
            {!readOnly ? (
              <div className="flow-option-actions">
                <Button
                  size="sm"
                  variant="ghost"
                  isDisabled={index === 0}
                  onPress={() => move(index, -1)}
                >
                  {t('settings.moveUp')}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  isDisabled={index === options.length - 1}
                  onPress={() => move(index, 1)}
                >
                  {t('settings.moveDown')}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  isDisabled={options.length <= 1}
                  aria-label={t('settings.removeOption', { index: index + 1 })}
                  onPress={() => onChange(options.filter((_, i) => i !== index))}
                >
                  ×
                </Button>
              </div>
            ) : null}
          </li>
        ))}
      </ol>
      {!readOnly && options.length < FLOW_LIMITS.quickReplyOptions ? (
        <Button
          size="sm"
          onPress={() =>
            onChange([
              ...options,
              {
                portId: nextPortId(
                  options.map((o) => o.portId),
                  'option',
                ),
                label: { th: '', en: '' },
              },
            ])
          }
        >
          {t('settings.addOption')}
        </Button>
      ) : null}
    </Group>
  );
}

const METRICS: QueueMetric[] = ['AVAILABLE_AGENTS', 'WAITING', 'OLDEST_WAIT_SEC'];
const QUEUE_OPERATORS: QueueComparison[] = ['gt', 'gte', 'lt', 'lte', 'eq'];
const EXPRESSION_OPERATORS = ['eq', 'ne', 'gt', 'gte', 'lt', 'lte'] as const;

/** the simple branch shape the form edits: `vars.<key> <op> <literal>` */
function simpleBranch(branch: ExpressionBranch) {
  const node = branch.expression.expression;
  if (
    node.type === 'comparison' &&
    node.left.type === 'ref' &&
    node.left.path[0] === 'vars' &&
    node.left.path.length === 2 &&
    node.right.type === 'literal'
  )
    return { key: node.left.path[1]!, operator: node.operator, value: node.right.value };
  return null;
}

function branchOf(
  portId: string,
  label: string | undefined,
  key: string,
  operator: (typeof EXPRESSION_OPERATORS)[number],
  value: FlowScalar,
): ExpressionBranch {
  return {
    portId,
    ...(label ? { label } : {}),
    expression: {
      language: 'DC_EXPR',
      version: 1,
      expression: {
        type: 'comparison',
        operator,
        left: { type: 'ref', path: ['vars', key] },
        right: { type: 'literal', value },
      },
    },
  };
}

function ConditionSettings({
  node,
  options,
  variableOptions,
  queueOptions,
  readOnly,
  update,
  onOpenHours,
}: {
  node: Extract<FlowStepNode, { type: 'CONDITION' }>;
  options: FlowOptions | null;
  variableOptions: { id: string; label: string }[];
  queueOptions: (selected: string | undefined) => { id: string; label: string }[];
  readOnly: boolean;
  update: (node: FlowStepNode) => void;
  onOpenHours: () => void;
}) {
  const { t } = useTranslation('flows');
  const config = node.config;
  const setKind = (kind: string) => {
    if (kind === config.kind) return;
    update({
      ...node,
      config:
        kind === 'BUSINESS_HOURS'
          ? { kind, scheduleId: '' }
          : kind === 'QUEUE_STATUS'
            ? { kind, queueId: '', metric: 'AVAILABLE_AGENTS', operator: 'gt', value: 0 }
            : {
                kind: 'EXPRESSION',
                branches: [
                  branchOf('branch1', undefined, variableOptions[0]?.id ?? 'topic', 'eq', ''),
                ],
              },
    });
  };
  return (
    <>
      <Select
        label={t('settings.conditionKind')}
        selectedKey={config.kind}
        isDisabled={readOnly}
        onSelectionChange={(key) => setKind(String(key))}
        options={(['BUSINESS_HOURS', 'QUEUE_STATUS', 'EXPRESSION'] as const).map((kind) => ({
          id: kind,
          label: t(`node.CONDITION_${kind}`),
        }))}
      />
      {config.kind === 'BUSINESS_HOURS' ? (
        <>
          <Select
            label={t('settings.schedule')}
            placeholder={t('settings.pick')}
            selectedKey={config.scheduleId || null}
            isDisabled={readOnly || !options}
            onSelectionChange={(key) =>
              update({ ...node, config: { ...config, scheduleId: String(key) } })
            }
            options={(options?.businessHours ?? []).map((schedule) => ({
              id: schedule.id,
              label:
                schedule.status === 'DRAFT'
                  ? t('settings.scheduleDraft', { name: schedule.name })
                  : schedule.name,
            }))}
          />
          <Button size="sm" variant="ghost" onPress={onOpenHours}>
            {t('settings.openSchedule')}
          </Button>
        </>
      ) : config.kind === 'QUEUE_STATUS' ? (
        <>
          <Select
            label={t('settings.queue')}
            placeholder={t('settings.pick')}
            selectedKey={config.queueId || null}
            isDisabled={readOnly || !options}
            onSelectionChange={(key) =>
              update({ ...node, config: { ...config, queueId: String(key) } })
            }
            options={queueOptions(config.queueId)}
          />
          <Select
            label={t('settings.metric')}
            selectedKey={config.metric}
            isDisabled={readOnly}
            onSelectionChange={(key) =>
              update({ ...node, config: { ...config, metric: key as QueueMetric } })
            }
            options={METRICS.map((metric) => ({
              id: metric,
              label: t(`settings.metric${metric}`),
            }))}
          />
          <div className="flows-grid-2">
            <Select
              label={t('settings.operator')}
              selectedKey={config.operator}
              isDisabled={readOnly}
              onSelectionChange={(key) =>
                update({ ...node, config: { ...config, operator: key as QueueComparison } })
              }
              options={QUEUE_OPERATORS.map((op) => ({ id: op, label: t(`settings.op_${op}`) }))}
            />
            <NumberField
              isRequired
              label={t('settings.value')}
              value={config.value}
              min={0}
              max={100_000}
              onChange={(value) =>
                value !== undefined && update({ ...node, config: { ...config, value } })
              }
            />
          </div>
        </>
      ) : (
        <Group title={t('settings.branches')}>
          <ol className="flow-options">
            {config.branches.map((branch, index) => {
              const simple = simpleBranch(branch);
              const replace = (next: ExpressionBranch) =>
                update({
                  ...node,
                  config: {
                    ...config,
                    branches: config.branches.map((b, i) => (i === index ? next : b)),
                  },
                });
              return (
                <li key={branch.portId} className="flow-option">
                  <span className="flow-option-title">
                    {t('settings.branchN', { index: index + 1 })}
                  </span>
                  <TextField
                    label={t('settings.branchLabel')}
                    value={branch.label ?? ''}
                    maxLength={40}
                    onChange={(label) => replace({ ...branch, label: label || undefined })}
                  />
                  {simple ? (
                    <div className="flows-grid-3">
                      <Select
                        label={t('settings.branchVar')}
                        selectedKey={simple.key}
                        isDisabled={readOnly}
                        onSelectionChange={(key) =>
                          replace(
                            branchOf(
                              branch.portId,
                              branch.label,
                              String(key),
                              simple.operator,
                              simple.value,
                            ),
                          )
                        }
                        options={
                          variableOptions.some((option) => option.id === simple.key)
                            ? variableOptions
                            : [...variableOptions, { id: simple.key, label: simple.key }]
                        }
                      />
                      <Select
                        label={t('settings.operator')}
                        selectedKey={simple.operator}
                        isDisabled={readOnly}
                        onSelectionChange={(key) =>
                          replace(
                            branchOf(
                              branch.portId,
                              branch.label,
                              simple.key,
                              key as (typeof EXPRESSION_OPERATORS)[number],
                              simple.value,
                            ),
                          )
                        }
                        options={EXPRESSION_OPERATORS.map((op) => ({
                          id: op,
                          label: op === 'ne' ? '≠' : t(`settings.op_${op}`),
                        }))}
                      />
                      <TextField
                        label={t('settings.branchValue')}
                        value={simple.value === null ? '' : String(simple.value)}
                        onChange={(text) => {
                          const value: FlowScalar =
                            text === 'true'
                              ? true
                              : text === 'false'
                                ? false
                                : text !== '' && !Number.isNaN(Number(text))
                                  ? Number(text)
                                  : text;
                          replace(
                            branchOf(
                              branch.portId,
                              branch.label,
                              simple.key,
                              simple.operator,
                              value,
                            ),
                          );
                        }}
                      />
                    </div>
                  ) : (
                    <code className="flows-muted">
                      {JSON.stringify(branch.expression.expression)}
                    </code>
                  )}
                  {!readOnly ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      isDisabled={config.branches.length <= 1}
                      aria-label={t('settings.removeBranch', { index: index + 1 })}
                      onPress={() =>
                        update({
                          ...node,
                          config: {
                            ...config,
                            branches: config.branches.filter((_, i) => i !== index),
                          },
                        })
                      }
                    >
                      ×
                    </Button>
                  ) : null}
                </li>
              );
            })}
          </ol>
          {!readOnly ? (
            <Button
              size="sm"
              onPress={() =>
                update({
                  ...node,
                  config: {
                    ...config,
                    branches: [
                      ...config.branches,
                      branchOf(
                        nextPortId(
                          config.branches.map((b) => b.portId),
                          'branch',
                        ),
                        undefined,
                        variableOptions[0]?.id ?? 'topic',
                        'eq',
                        '',
                      ),
                    ],
                  },
                })
              }
            >
              {t('settings.addBranch')}
            </Button>
          ) : null}
          <p className="flows-muted">{t('settings.elseNote')}</p>
        </Group>
      )}
    </>
  );
}

/** #1372 6a: which customer details go into which variables; the type of each variable must match */
function IdentifySettings({
  node,
  variables,
  voice,
  readOnly,
  update,
}: {
  node: Extract<FlowStepNode, { type: 'IDENTIFY' }>;
  variables: FlowDocumentV1['variables'];
  voice: boolean;
  readOnly: boolean;
  update: (node: FlowStepNode) => void;
}) {
  const { t } = useTranslation('flows');
  const assign = node.config.assign ?? [];
  const typeName = (type: string) => t(`variables.type_${type}` as never);
  return (
    <Group title={t('settings.identify.title')}>
      <p className="flows-muted">
        {t(voice ? 'settings.identify.helpVoice' : 'settings.identify.help')}
      </p>
      {CUSTOMER_FIELDS.map((field) => {
        const type = CUSTOMER_FIELD_TYPES[field];
        const current = assign.find((item) => item.field === field)?.var;
        // a variable another field already keeps into is not offered again
        const takenElsewhere = new Set(
          assign.filter((item) => item.field !== field).map((item) => item.var),
        );
        const fitting = variables.filter(
          (variable) => variable.type === type && !takenElsewhere.has(variable.key),
        );
        const chosen = current ? variables.find((variable) => variable.key === current) : undefined;
        // what the step keeps into stays shown, with what is wrong with it, until it is changed
        const error = !current
          ? undefined
          : !chosen
            ? t('settings.identify.missing', { name: current })
            : chosen.type !== type
              ? t('settings.identify.wrongType', { name: current, type: typeName(type) })
              : takenElsewhere.has(current)
                ? t('settings.identify.taken', { name: current })
                : undefined;
        const label = (key: string) => {
          const variable = variables.find((item) => item.key === key);
          return variable?.label ? `${variable.label} (${key})` : key;
        };
        return (
          <Select
            key={field}
            label={t(`settings.identify.${field}` as never)}
            selectedKey={current ?? NONE}
            isDisabled={readOnly}
            isInvalid={error !== undefined}
            errorMessage={error}
            description={
              fitting.length || current
                ? undefined
                : t('settings.identify.noVariable', { type: typeName(type) })
            }
            onSelectionChange={(key) => {
              const rest = assign.filter((item) => item.field !== field);
              const next =
                key === NONE || key === null ? rest : [...rest, { field, var: String(key) }];
              // kept in the order of the fields, so a document does not change by the order of picking
              next.sort(
                (a, b) => CUSTOMER_FIELDS.indexOf(a.field) - CUSTOMER_FIELDS.indexOf(b.field),
              );
              update({ ...node, config: { assign: next } });
            }}
            options={[
              { id: NONE, label: t('settings.identify.keep') },
              ...fitting.map((variable) => ({ id: variable.key, label: label(variable.key) })),
              ...(current && !fitting.some((variable) => variable.key === current)
                ? [{ id: current, label: label(current) }]
                : []),
            ]}
          />
        );
      })}
      <p className="flows-muted">
        {t(voice ? 'settings.identify.noteVoice' : 'settings.identify.note')}
      </p>
    </Group>
  );
}

/**
 * #1372 6e which subflow runs and what crosses: each input of its contract from a variable of this flow, each output
 * into one. Only variables of the same type are offered; a value given in confidence stays in confidence both ways.
 */
function SubflowSettings({
  node,
  family,
  variables,
  subflows,
  readOnly,
  update,
}: {
  node: Extract<FlowStepNode, { type: 'SUBFLOW' }>;
  family: FlowDocumentV1['family'];
  variables: FlowDocumentV1['variables'];
  subflows: FlowSubflowOption[] | undefined;
  readOnly: boolean;
  update: (node: FlowStepNode) => void;
}) {
  const { t } = useTranslation('flows');
  const config = node.config;
  const offered = (subflows ?? []).filter((subflow) => subflow.family === family);
  const chosen = offered.find((subflow) => subflow.id === config.flowId.toLowerCase());
  const label = (key: string) => {
    const variable = variables.find((item) => item.key === key);
    return variable?.label ? `${variable.label} (${key})` : key;
  };
  const fitting = (type: string, sensitiveOnly: boolean, allowSensitive: boolean) =>
    variables.filter(
      (variable) =>
        variable.type === type &&
        (!sensitiveOnly || variable.sensitive) &&
        (allowSensitive || !variable.sensitive),
    );
  const typeName = (type: string) => t(`variables.type_${type}` as never);
  return (
    <Group title={t('settings.subflow.title')}>
      <p className="flows-muted">{t('settings.subflow.help')}</p>
      <Select
        label={t('settings.subflow.flow')}
        placeholder={t('settings.pick')}
        selectedKey={config.flowId ? config.flowId.toLowerCase() : null}
        isDisabled={readOnly || subflows === undefined}
        isRequired
        isInvalid={subflows !== undefined && !chosen}
        errorMessage={t(config.flowId ? 'settings.subflow.missing' : 'settings.subflow.pickOne')}
        description={
          subflows === undefined
            ? t('settings.subflow.loading')
            : offered.length
              ? undefined
              : t('settings.subflow.none')
        }
        onSelectionChange={(key) =>
          // what crosses belongs to the subflow picked: a new one starts with nothing mapped
          update({ ...node, config: { flowId: String(key), inputs: [], outputs: [] } })
        }
        options={[
          ...offered.map((subflow) => ({ id: subflow.id, label: subflow.name })),
          ...(config.flowId && !chosen
            ? [{ id: config.flowId.toLowerCase(), label: t('settings.subflow.unknown') }]
            : []),
        ]}
      />
      {chosen ? (
        <>
          <h4 className="flow-settings-heading">{t('settings.subflow.inputs')}</h4>
          {chosen.contract.inputs.length === 0 ? (
            <p className="flows-muted">{t('settings.subflow.noInputs')}</p>
          ) : null}
          {chosen.contract.inputs.map((slot) => {
            const given = config.inputs?.find((item) => item.key === slot.key);
            const current = given && 'var' in given.source ? given.source.var : undefined;
            const options = fitting(slot.type, false, slot.sensitive);
            return (
              <Select
                key={slot.key}
                label={slot.key}
                description={t(
                  slot.required
                    ? 'settings.subflow.inputRequired'
                    : 'settings.subflow.inputOptional',
                  { type: typeName(slot.type) },
                )}
                selectedKey={current ?? NONE}
                isDisabled={readOnly}
                isRequired={slot.required}
                isInvalid={slot.required && !current}
                errorMessage={t('settings.subflow.inputMissing')}
                onSelectionChange={(key) => {
                  const rest = (config.inputs ?? []).filter((item) => item.key !== slot.key);
                  const inputs =
                    key === NONE || key === null
                      ? rest
                      : [...rest, { key: slot.key, source: { var: String(key) } }];
                  update({ ...node, config: { ...config, inputs } });
                }}
                options={[
                  { id: NONE, label: t('settings.subflow.notGiven') },
                  ...options.map((variable) => ({ id: variable.key, label: label(variable.key) })),
                  ...(current && !options.some((variable) => variable.key === current)
                    ? [{ id: current, label: label(current) }]
                    : []),
                ]}
              />
            );
          })}
          <h4 className="flow-settings-heading">{t('settings.subflow.outputs')}</h4>
          {chosen.contract.outputs.length === 0 ? (
            <p className="flows-muted">{t('settings.subflow.noOutputs')}</p>
          ) : null}
          {chosen.contract.outputs.map((slot) => {
            const current = config.outputs?.find((item) => item.key === slot.key)?.var;
            // two outputs never fill the same variable
            const taken = new Set(
              (config.outputs ?? [])
                .filter((item) => item.key !== slot.key)
                .map((item) => item.var),
            );
            const options = fitting(slot.type, slot.sensitive, true).filter(
              (variable) => !taken.has(variable.key),
            );
            return (
              <Select
                key={slot.key}
                label={slot.key}
                description={t('settings.subflow.outputHelp', { type: typeName(slot.type) })}
                selectedKey={current ?? NONE}
                isDisabled={readOnly}
                onSelectionChange={(key) => {
                  const rest = (config.outputs ?? []).filter((item) => item.key !== slot.key);
                  const outputs =
                    key === NONE || key === null
                      ? rest
                      : [...rest, { key: slot.key, var: String(key) }];
                  update({ ...node, config: { ...config, outputs } });
                }}
                options={[
                  { id: NONE, label: t('settings.subflow.notKept') },
                  ...options.map((variable) => ({ id: variable.key, label: label(variable.key) })),
                  ...(current && !options.some((variable) => variable.key === current)
                    ? [{ id: current, label: label(current) }]
                    : []),
                ]}
              />
            );
          })}
          <p className="flows-muted">{t('settings.subflow.note')}</p>
        </>
      ) : null}
    </Group>
  );
}

/**
 * #1372 6f which table, which value is the key, and which columns go into which variables. A column fills only a
 * variable of its type; a row found without a value in a column leaves the variable as it was.
 */
function LookupSettings({
  node,
  variables,
  tables,
  readOnly,
  update,
}: {
  node: Extract<FlowStepNode, { type: 'LOOKUP' }>;
  variables: FlowDocumentV1['variables'];
  tables: FlowOptions['dataTables'];
  readOnly: boolean;
  update: (node: FlowStepNode) => void;
}) {
  const { t } = useTranslation('flows');
  const config = node.config;
  const chosen = tables?.find((table) => table.id === config.tableId.toLowerCase());
  const assign = config.assign ?? [];
  const set = (next: Partial<typeof config>) => update({ ...node, config: { ...config, ...next } });
  const label = (key: string) => {
    const variable = variables.find((item) => item.key === key);
    return variable?.label ? `${variable.label} (${key})` : key;
  };
  const typeName = (type: string) => t(`variables.type_${type}` as never);
  const fromVar = 'var' in config.key;
  const keyVar = 'var' in config.key ? config.key.var : '';
  return (
    <Group title={t('settings.lookup.title')}>
      <p className="flows-muted">{t('settings.lookup.help')}</p>
      <Select
        label={t('settings.lookup.table')}
        placeholder={t('settings.pick')}
        selectedKey={config.tableId ? config.tableId.toLowerCase() : null}
        isDisabled={readOnly || tables === undefined}
        isRequired
        isInvalid={tables !== undefined && !chosen}
        errorMessage={t(config.tableId ? 'settings.lookup.missing' : 'settings.lookup.pickOne')}
        description={
          tables === undefined
            ? t('settings.lookup.loading')
            : tables.length
              ? undefined
              : t('settings.lookup.none')
        }
        onSelectionChange={(key) =>
          // the columns belong to the table picked: a new one starts with nothing kept
          set({ tableId: String(key), assign: [] })
        }
        options={[
          ...(tables ?? []).map((table) => ({ id: table.id, label: table.name })),
          ...(config.tableId && !chosen
            ? [{ id: config.tableId.toLowerCase(), label: t('settings.lookup.unknown') }]
            : []),
        ]}
      />
      <Select
        label={t('settings.lookup.keySource')}
        selectedKey={fromVar ? 'var' : 'value'}
        isDisabled={readOnly}
        onSelectionChange={(key) => set({ key: key === 'var' ? { var: '' } : { value: '' } })}
        options={[
          { id: 'var', label: t('settings.lookup.keyVar') },
          { id: 'value', label: t('settings.lookup.keyValue') },
        ]}
      />
      {'var' in config.key ? (
        <Select
          label={t('settings.lookup.keyVariable')}
          placeholder={t('settings.pick')}
          description={t('settings.lookup.keyHelp')}
          selectedKey={keyVar || null}
          isDisabled={readOnly}
          isRequired
          isInvalid={!keyVar || !variables.some((variable) => variable.key === keyVar)}
          errorMessage={t('settings.lookup.keyMissing')}
          onSelectionChange={(key) => set({ key: { var: String(key) } })}
          options={[
            ...variables.map((variable) => ({ id: variable.key, label: label(variable.key) })),
            ...(keyVar && !variables.some((variable) => variable.key === keyVar)
              ? [{ id: keyVar, label: label(keyVar) }]
              : []),
          ]}
        />
      ) : (
        <TextField
          label={t('settings.lookup.keyFixed')}
          description={t('settings.lookup.keyHelp')}
          value={config.key.value === null ? '' : String(config.key.value)}
          isReadOnly={readOnly}
          onChange={(text) => set({ key: { value: text } })}
        />
      )}
      {chosen ? (
        <>
          <h4 className="flow-settings-heading">{t('settings.lookup.columns')}</h4>
          {chosen.columns.length === 0 ? (
            <p className="flows-muted">{t('settings.lookup.noColumns')}</p>
          ) : null}
          {chosen.columns.map((column) => {
            const current = assign.find((item) => item.column === column.key)?.var;
            // two columns never fill the same variable
            const taken = new Set(
              assign.filter((item) => item.column !== column.key).map((item) => item.var),
            );
            const fitting = variables.filter(
              (variable) => variable.type === column.type && !taken.has(variable.key),
            );
            const kept = current
              ? variables.find((variable) => variable.key === current)
              : undefined;
            const error = !current
              ? undefined
              : !kept
                ? t('settings.identify.missing', { name: current })
                : kept.type !== column.type
                  ? t('settings.identify.wrongType', {
                      name: current,
                      type: typeName(column.type),
                    })
                  : undefined;
            return (
              <Select
                key={column.key}
                label={column.label ? `${column.label} (${column.key})` : column.key}
                description={
                  fitting.length || current
                    ? t('settings.lookup.columnHelp', { type: typeName(column.type) })
                    : t('settings.identify.noVariable', { type: typeName(column.type) })
                }
                selectedKey={current ?? NONE}
                isDisabled={readOnly}
                isInvalid={error !== undefined}
                errorMessage={error}
                onSelectionChange={(key) => {
                  const rest = assign.filter((item) => item.column !== column.key);
                  const next =
                    key === NONE || key === null
                      ? rest
                      : [...rest, { column: column.key, var: String(key) }];
                  // kept in the order of the table's columns
                  const order = chosen.columns.map((item) => item.key);
                  next.sort((a, b) => order.indexOf(a.column) - order.indexOf(b.column));
                  set({ assign: next });
                }}
                options={[
                  { id: NONE, label: t('settings.lookup.notKept') },
                  ...fitting.map((variable) => ({ id: variable.key, label: label(variable.key) })),
                  ...(current && !fitting.some((variable) => variable.key === current)
                    ? [{ id: current, label: label(current) }]
                    : []),
                ]}
              />
            );
          })}
          {assign
            .filter((item) => !chosen.columns.some((column) => column.key === item.column))
            .map((item) => (
              <p key={item.column} className="flows-error-text" role="alert">
                {t('settings.lookup.columnGone', { column: item.column, name: item.var })}
              </p>
            ))}
        </>
      ) : null}
      <p className="flows-muted">{t('settings.lookup.note')}</p>
    </Group>
  );
}

/** #1372 6g the question, who is asked, and where the score goes */
function SurveySettings({
  node,
  variables,
  voice,
  readOnly,
  update,
}: {
  node: Extract<FlowStepNode, { type: 'SURVEY' }>;
  variables: FlowDocumentV1['variables'];
  voice: boolean;
  readOnly: boolean;
  update: (node: FlowStepNode) => void;
}) {
  const { t } = useTranslation('flows');
  const config = node.config;
  const set = (next: Partial<StepConfig<'SURVEY'>>) =>
    update({ ...node, config: { ...config, ...next } } as FlowStepNode);
  const labelOf = (variable: FlowDocumentV1['variables'][number]) =>
    variable.label ? `${variable.label} (${variable.key})` : variable.key;
  const numbers = variables
    .filter((variable) => variable.type === 'number')
    .map((variable) => ({ id: variable.key, label: labelOf(variable) }));
  // the variable the score is kept in stays shown, with what is wrong with it, until it is changed
  const kept = config.assign ? variables.find((v) => v.key === config.assign) : undefined;
  const typeName = t('variables.type_number' as never);
  const assignError = !config.assign
    ? undefined
    : !kept
      ? t('settings.identify.missing', { name: config.assign })
      : kept.type !== 'number'
        ? t('settings.identify.wrongType', { name: config.assign, type: typeName })
        : undefined;
  const assignOptions = [
    { id: NONE, label: t('settings.assignNone') },
    ...numbers,
    ...(config.assign && assignError
      ? [{ id: config.assign, label: kept ? labelOf(kept) : config.assign }]
      : []),
  ];
  const timeout = voice
    ? { min: FLOW_LIMITS.voiceTimeoutSecMin, max: FLOW_LIMITS.voiceTimeoutSecMax }
    : { min: FLOW_LIMITS.collectTimeoutSecMin, max: FLOW_LIMITS.collectTimeoutSecMax };
  return (
    <>
      <Group title={t('settings.survey.question')}>
        <p className="flows-muted">
          {t(voice ? 'settings.survey.helpVoice' : 'settings.survey.helpChat')}
        </p>
        {voice ? (
          <>
            <AudioFields
              title={t('settings.survey.prompt')}
              description={t('settings.survey.promptHelpVoice')}
              value={config.audio ?? {}}
              onChange={(audio) => set({ audio })}
            />
            <AudioFields
              title={t('settings.survey.retry')}
              value={config.retryAudio}
              optional
              onChange={(retryAudio) => set({ retryAudio })}
            />
          </>
        ) : (
          <>
            <LocalizedFields
              value={config.prompt ?? {}}
              labels={[t('settings.promptTh'), t('settings.promptEn')]}
              onChange={(prompt) => set({ prompt })}
            />
            <LocalizedFields
              value={config.retryPrompt}
              labels={[t('settings.retryTh'), t('settings.retryEn')]}
              warnMissingEnglish={false}
              onChange={(retryPrompt) =>
                set({ retryPrompt: retryPrompt.th || retryPrompt.en ? retryPrompt : undefined })
              }
            />
          </>
        )}
        <div className="flows-grid-2">
          <NumberField
            isRequired
            label={t('settings.timeout')}
            description={t(voice ? 'voice.timeoutHelp' : 'settings.timeoutHelp')}
            value={config.timeoutSec}
            min={timeout.min}
            max={timeout.max}
            onChange={(timeoutSec) => timeoutSec !== undefined && set({ timeoutSec })}
          />
          <NumberField
            isRequired
            label={t('settings.attempts')}
            description={t('settings.attemptsHelp')}
            value={config.maxAttempts}
            min={1}
            max={FLOW_LIMITS.collectAttemptsMax}
            onChange={(maxAttempts) => maxAttempts !== undefined && set({ maxAttempts })}
          />
        </div>
        <Select
          label={t('settings.survey.assign')}
          description={
            numbers.length || config.assign
              ? t('settings.survey.assignHelp')
              : t('settings.identify.noVariable', { type: typeName })
          }
          selectedKey={config.assign ?? NONE}
          isDisabled={readOnly}
          isInvalid={assignError !== undefined}
          errorMessage={assignError}
          onSelectionChange={(key) => set({ assign: key === NONE ? undefined : String(key) })}
          options={assignOptions}
        />
      </Group>
      <Group title={t('settings.survey.who')}>
        <NumberField
          isRequired
          label={t('settings.survey.sample')}
          description={t('settings.survey.sampleHelp')}
          value={config.samplePercent}
          min={1}
          max={100}
          onChange={(samplePercent) => samplePercent !== undefined && set({ samplePercent })}
        />
        <NumberField
          isRequired
          label={t('settings.survey.suppress')}
          description={t('settings.survey.suppressHelp', {
            max: FLOW_LIMITS.surveySuppressDaysMax,
          })}
          value={config.suppressDays}
          min={0}
          max={FLOW_LIMITS.surveySuppressDaysMax}
          onChange={(suppressDays) => suppressDays !== undefined && set({ suppressDays })}
        />
        <p className="flows-muted">
          {t(voice ? 'settings.survey.noteVoice' : 'settings.survey.noteChat')}
        </p>
      </Group>
    </>
  );
}

function SetvarSettings({
  node,
  variableOptions,
  update,
}: {
  node: Extract<FlowStepNode, { type: 'SETVAR' }>;
  variableOptions: { id: string; label: string }[];
  update: (node: FlowStepNode) => void;
}) {
  const { t } = useTranslation('flows');
  const assignments = node.config.assignments;
  const set = (next: typeof assignments) => update({ ...node, config: { assignments: next } });
  return (
    <Group title={t('settings.assignments')}>
      <ol className="flow-options">
        {assignments.map((assignment, index) => {
          const fromVar = 'var' in assignment.value;
          const replace = (next: (typeof assignments)[number]) =>
            set(assignments.map((a, i) => (i === index ? next : a)));
          return (
            <li key={index} className="flow-option">
              <div className="flows-grid-2">
                <Select
                  label={t('settings.assignVar')}
                  selectedKey={assignment.var || null}
                  onSelectionChange={(key) => replace({ ...assignment, var: String(key) })}
                  options={variableOptions}
                />
                <Select
                  label={t('settings.assignSource')}
                  selectedKey={fromVar ? 'var' : 'value'}
                  onSelectionChange={(key) =>
                    replace({
                      ...assignment,
                      value: key === 'var' ? { var: variableOptions[0]?.id ?? '' } : { value: '' },
                    })
                  }
                  options={[
                    { id: 'value', label: t('settings.sourceValue') },
                    { id: 'var', label: t('settings.sourceVar') },
                  ]}
                />
              </div>
              {'var' in assignment.value ? (
                <Select
                  label={t('settings.sourceVar')}
                  selectedKey={assignment.value.var || null}
                  onSelectionChange={(key) =>
                    replace({ ...assignment, value: { var: String(key) } })
                  }
                  options={variableOptions}
                />
              ) : (
                <TextField
                  label={t('settings.sourceValue')}
                  value={assignment.value.value === null ? '' : String(assignment.value.value)}
                  onChange={(text) => replace({ ...assignment, value: { value: text } })}
                />
              )}
              <Button
                size="sm"
                variant="ghost"
                aria-label={t('settings.removeAssignment', { index: index + 1 })}
                onPress={() => set(assignments.filter((_, i) => i !== index))}
              >
                ×
              </Button>
            </li>
          );
        })}
      </ol>
      <Button
        size="sm"
        isDisabled={variableOptions.length === 0}
        onPress={() =>
          set([...assignments, { var: variableOptions[0]?.id ?? '', value: { value: '' } }])
        }
      >
        {t('settings.addAssignment')}
      </Button>
    </Group>
  );
}

export type { FlowT };
