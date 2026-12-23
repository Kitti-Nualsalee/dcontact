/**
 * #1331: settings of the BOT and API steps (ADR-042 §10, plan §5.5). What leaves D-Contact is chosen
 * by name: a variable is sent only when listed here, and a sensitive one only when ticked.
 */
import { useTranslation } from '@d-contact/i18n/react';
import {
  FLOW_LIMITS,
  type ApiResultMapping,
  type ExchangeInput,
  type ExchangeOutput,
  type FlowDocumentV1,
  type FlowStepNode,
} from '@d-contact/flow-engine';
import { Button, Checkbox, Select, TextField } from '@d-contact/ui-react';
import type { FlowOptions } from './api.js';
import { Group, NumberField } from './fields.js';
import { withVariable } from './exchange.js';

type BotNode = Extract<FlowStepNode, { type: 'BOT' }>;
type ApiNode = Extract<FlowStepNode, { type: 'API' }>;
type VariableOption = { id: string; label: string };

/** seconds an API step may make the customer wait, offered as a list (plan §5.5: 0.2–3 s) */
const API_TIMEOUTS_MS = [200, 500, 1_000, 1_500, 2_000, 2_500, 3_000];

const EXCHANGE_NAME = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;
const RESULT_PATH = /^[A-Za-z0-9_$-]+(\.[A-Za-z0-9_$-]+)*$/;

/** the picked item stays listed when it was turned off or removed, so the field never looks empty */
function pickOptions(
  t: (key: never, options?: object) => string,
  list: readonly { id: string; name: string; enabled: boolean }[],
  selected: string,
): { id: string; label: string }[] {
  const items = list.map((item) => ({
    id: item.id,
    label: item.enabled
      ? item.name
      : t('automation.bots.endpointOff' as never, { name: item.name }),
  }));
  if (!selected || items.some((item) => item.id === selected)) return items;
  return [...items, { id: selected, label: t('automation.step.missing' as never) }];
}

function Exchange<T extends { var: string }>({
  title,
  help,
  items,
  sourceLabel,
  sourceOf,
  withSource,
  sourceValid,
  rule,
  variableOptions,
  sensitive,
  addLabel,
  removeLabel,
  blank,
  onChange,
}: {
  title: string;
  help: string;
  items: readonly T[];
  sourceLabel: string;
  sourceOf: (item: T) => string;
  withSource: (item: T, value: string) => T;
  sourceValid: (value: string) => boolean;
  /** shown under a value that breaks it */
  rule: string;
  variableOptions: VariableOption[];
  /** inputs only: a sensitive variable needs a tick before it can leave */
  sensitive?: (variable: string) => boolean;
  addLabel: string;
  removeLabel: (index: number) => string;
  blank: () => T;
  onChange: (items: T[]) => void;
}) {
  const { t } = useTranslation('flows');
  const replace = (index: number, next: T) =>
    onChange(items.map((item, i) => (i === index ? next : item)));
  return (
    <Group title={title}>
      <p className="flows-muted">{help}</p>
      {items.length ? (
        <ol className="flow-options">
          {items.map((item, index) => {
            const source = sourceOf(item);
            // an empty row is still being filled in; the flow check reports it if it stays empty
            const invalid = source !== '' && !sourceValid(source);
            const input = item as unknown as ExchangeInput;
            return (
              <li key={index} className="flow-option">
                <div className="flows-grid-2">
                  <TextField
                    label={sourceLabel}
                    value={source}
                    maxLength={200}
                    isInvalid={invalid}
                    errorMessage={invalid ? rule : undefined}
                    onChange={(value) => replace(index, withSource(item, value.trim()))}
                  />
                  <Select
                    label={t('settings.assignVar')}
                    selectedKey={item.var || null}
                    onSelectionChange={(key) => replace(index, withVariable(item, String(key)))}
                    options={variableOptions}
                  />
                </div>
                {sensitive?.(item.var) ? (
                  <Checkbox
                    isSelected={input.allowSensitive === true}
                    onChange={(allowSensitive) => {
                      const { allowSensitive: _old, ...rest } = input;
                      replace(index, {
                        ...rest,
                        ...(allowSensitive ? { allowSensitive } : {}),
                      } as unknown as T);
                    }}
                  >
                    {t('automation.step.allowSensitive')}
                  </Checkbox>
                ) : null}
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label={removeLabel(index)}
                  onPress={() => onChange(items.filter((_, i) => i !== index))}
                >
                  ×
                </Button>
              </li>
            );
          })}
        </ol>
      ) : null}
      <Button
        size="sm"
        isDisabled={variableOptions.length === 0 || items.length >= FLOW_LIMITS.exchangeFields}
        onPress={() => onChange([...items, blank()])}
      >
        {addLabel}
      </Button>
    </Group>
  );
}

/** drops the empty optional lists, so an untouched step keeps the document it had */
function lists<T extends object>(config: T): T {
  return Object.fromEntries(
    Object.entries(config).filter(
      ([, value]) => value !== undefined && !(Array.isArray(value) && value.length === 0),
    ),
  ) as T;
}

export function BotSettings({
  document,
  node,
  options,
  variableOptions,
  update,
}: {
  document: FlowDocumentV1;
  node: BotNode;
  options: FlowOptions | null;
  variableOptions: VariableOption[];
  update: (node: FlowStepNode) => void;
}) {
  const { t } = useTranslation('flows');
  const config = node.config;
  const set = (next: Partial<BotNode['config']>) =>
    update({ ...node, config: lists({ ...config, ...next }) });
  const sensitive = (key: string) =>
    document.variables.some((variable) => variable.key === key && variable.sensitive);
  // #1365 a voice flow hands the call to a voice bot only; a chat flow never does
  const voice = document.family === 'VOICE';
  const participants = (options?.participants ?? []).filter(
    (participant) => (participant.kind === 'VOICE_SIP') === voice,
  );
  const picked = participants.find((participant) => participant.id === config.participantId);
  return (
    <>
      <Select
        label={t('automation.step.bot')}
        placeholder={t('settings.pick')}
        selectedKey={config.participantId || null}
        isDisabled={!options}
        isInvalid={!config.participantId}
        errorMessage={
          !config.participantId
            ? t(voice ? 'automation.step.pickBotVoice' : 'automation.step.pickBot')
            : undefined
        }
        description={
          participants.length === 0
            ? t(voice ? 'automation.step.noBotsVoice' : 'automation.step.noBots')
            : picked
              ? t(`automation.kindHelp.${picked.kind}`)
              : undefined
        }
        onSelectionChange={(key) => set({ participantId: String(key) })}
        options={pickOptions(t as never, participants, config.participantId)}
      />
      <Exchange<ExchangeInput>
        title={t('automation.step.inputs')}
        help={t('automation.step.inputsHelp')}
        items={config.inputs ?? []}
        sourceLabel={t('automation.step.sendAs')}
        sourceOf={(item) => item.name}
        withSource={(item, name) => ({ ...item, name })}
        sourceValid={(value) => EXCHANGE_NAME.test(value)}
        rule={t('automation.step.nameRule')}
        variableOptions={variableOptions}
        sensitive={sensitive}
        addLabel={t('automation.step.addInput')}
        removeLabel={(index) => t('automation.step.removeInput', { index: index + 1 })}
        blank={() => ({ name: '', var: variableOptions[0]?.id ?? '' })}
        onChange={(inputs) => set({ inputs })}
      />
      <Exchange<ExchangeOutput>
        title={t('automation.step.outputs')}
        help={t('automation.step.outputsHelp')}
        items={config.outputs ?? []}
        sourceLabel={t('automation.step.outputName')}
        sourceOf={(item) => item.name}
        withSource={(item, name) => ({ ...item, name })}
        sourceValid={(value) => EXCHANGE_NAME.test(value)}
        rule={t('automation.step.nameRule')}
        variableOptions={variableOptions}
        addLabel={t('automation.step.addOutput')}
        removeLabel={(index) => t('automation.step.removeOutput', { index: index + 1 })}
        blank={() => ({ name: '', var: variableOptions[0]?.id ?? '' })}
        onChange={(outputs) => set({ outputs })}
      />
      <Group title={t(voice ? 'automation.step.limitsVoice' : 'automation.step.limits')}>
        <div className="flows-grid-2">
          <NumberField
            label={t(voice ? 'automation.step.turnTimeoutVoice' : 'automation.step.turnTimeout')}
            description={t(
              voice ? 'automation.step.turnTimeoutVoiceHelp' : 'automation.step.turnTimeoutHelp',
            )}
            value={config.turnTimeoutSec}
            min={FLOW_LIMITS.botTurnSecMin}
            max={FLOW_LIMITS.botTurnSecMax}
            isRequired
            onChange={(value) => value !== undefined && set({ turnTimeoutSec: value })}
          />
          {voice ? null : (
            <NumberField
              label={t('automation.step.idleTimeout')}
              description={t('automation.step.idleTimeoutHelp')}
              value={config.idleTimeoutSec}
              min={FLOW_LIMITS.botIdleSecMin}
              max={FLOW_LIMITS.botIdleSecMax}
              isRequired
              onChange={(value) => value !== undefined && set({ idleTimeoutSec: value })}
            />
          )}
          <NumberField
            label={t('automation.step.sessionTimeout')}
            description={t(
              voice
                ? 'automation.step.sessionTimeoutVoiceHelp'
                : 'automation.step.sessionTimeoutHelp',
            )}
            value={config.sessionTimeoutSec}
            min={FLOW_LIMITS.botSessionSecMin}
            max={voice ? FLOW_LIMITS.botVoiceSessionSecMax : FLOW_LIMITS.botSessionSecMax}
            isRequired
            onChange={(value) => value !== undefined && set({ sessionTimeoutSec: value })}
          />
          {voice ? null : (
            <NumberField
              label={t('automation.step.maxTurns')}
              description={t('automation.step.maxTurnsHelp')}
              value={config.maxTurns}
              min={1}
              max={FLOW_LIMITS.botTurnsMax}
              isRequired
              onChange={(value) => value !== undefined && set({ maxTurns: value })}
            />
          )}
        </div>
      </Group>
      <p className="flows-muted">
        {t(voice ? 'automation.step.botNoteVoice' : 'automation.step.botNote')}
      </p>
    </>
  );
}

export function ApiSettings({
  document,
  node,
  options,
  variableOptions,
  update,
}: {
  document: FlowDocumentV1;
  node: ApiNode;
  options: FlowOptions | null;
  variableOptions: VariableOption[];
  update: (node: FlowStepNode) => void;
}) {
  const { t } = useTranslation('flows');
  const config = node.config;
  const set = (next: Partial<ApiNode['config']>) =>
    update({ ...node, config: lists({ ...config, ...next }) });
  const sensitive = (key: string) =>
    document.variables.some((variable) => variable.key === key && variable.sensitive);
  const connections = options?.connections ?? [];
  const path = config.path ?? '';
  const pathInvalid =
    path !== '' &&
    (!path.startsWith('/') ||
      /[\s#\\]|\.\.|\/\/|%2e|%2f|%5c/i.test(path.replace(/\{\{[^}]*\}\}/g, 'x')));
  return (
    <>
      <Select
        label={t('automation.step.endpoint')}
        placeholder={t('settings.pick')}
        selectedKey={config.connectionId || null}
        isDisabled={!options}
        isInvalid={!config.connectionId}
        errorMessage={!config.connectionId ? t('automation.step.pickEndpoint') : undefined}
        description={connections.length === 0 ? t('automation.step.noEndpoints') : undefined}
        onSelectionChange={(key) => set({ connectionId: String(key) })}
        options={pickOptions(t as never, connections, config.connectionId)}
      />
      <div className="flows-grid-2">
        <Select
          label={t('automation.step.method')}
          selectedKey={config.method}
          onSelectionChange={(key) =>
            set({
              method: key as ApiNode['config']['method'],
              ...(key === 'GET' ? { body: [] } : {}),
            })
          }
          options={[
            { id: 'GET', label: t('automation.step.methodGet') },
            { id: 'POST', label: t('automation.step.methodPost') },
          ]}
        />
        <TextField
          label={t('automation.step.path')}
          description={t('automation.step.pathHelp', { example: '{{vars.orderId}}' })}
          value={path}
          maxLength={FLOW_LIMITS.apiPathLength}
          isInvalid={pathInvalid}
          errorMessage={pathInvalid ? t('automation.step.pathRule') : undefined}
          onChange={(value) => set({ path: value.trim() === '' ? undefined : value.trim() })}
        />
      </div>
      {config.method === 'POST' ? (
        <Exchange<ExchangeInput>
          title={t('automation.step.body')}
          help={t('automation.step.bodyHelp')}
          items={config.body ?? []}
          sourceLabel={t('automation.step.sendAs')}
          sourceOf={(item) => item.name}
          withSource={(item, name) => ({ ...item, name })}
          sourceValid={(value) => EXCHANGE_NAME.test(value)}
          rule={t('automation.step.nameRule')}
          variableOptions={variableOptions}
          sensitive={sensitive}
          addLabel={t('automation.step.addInput')}
          removeLabel={(index) => t('automation.step.removeInput', { index: index + 1 })}
          blank={() => ({ name: '', var: variableOptions[0]?.id ?? '' })}
          onChange={(body) => set({ body })}
        />
      ) : null}
      <Exchange<ApiResultMapping>
        title={t('automation.step.results')}
        help={t('automation.step.resultsHelp')}
        items={config.results ?? []}
        sourceLabel={t('automation.step.resultPath')}
        sourceOf={(item) => item.path}
        withSource={(item, value) => ({ ...item, path: value })}
        sourceValid={(value) =>
          value.length <= FLOW_LIMITS.apiResultPathLength && RESULT_PATH.test(value)
        }
        rule={t('automation.step.resultPathRule')}
        variableOptions={variableOptions}
        addLabel={t('automation.step.addResult')}
        removeLabel={(index) => t('automation.step.removeResult', { index: index + 1 })}
        blank={() => ({ path: '', var: variableOptions[0]?.id ?? '' })}
        onChange={(results) => set({ results })}
      />
      <div className="flows-grid-2">
        <Select
          label={t('automation.step.apiTimeout')}
          selectedKey={String(config.timeoutMs)}
          onSelectionChange={(key) => set({ timeoutMs: Number(key) })}
          options={[...new Set([...API_TIMEOUTS_MS, config.timeoutMs])]
            .sort((a, b) => a - b)
            .map((ms) => ({ id: String(ms), label: String(ms / 1000) }))}
        />
        <NumberField
          label={t('automation.step.retries')}
          description={t('automation.step.retriesHelp')}
          value={config.retries}
          min={0}
          max={FLOW_LIMITS.apiRetriesMax}
          isRequired
          onChange={(value) => value !== undefined && set({ retries: value })}
        />
      </div>
      <p className="flows-muted">{t('automation.step.apiNote')}</p>
    </>
  );
}
