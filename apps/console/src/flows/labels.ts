/**
 * #1201: names the Designer shows for steps, exits and diagnostics. The compiler's own messages are English
 * for engineers; the screen translates from the code and keeps the message under "technical details".
 */
import type { TFunction } from 'i18next';
import {
  outputPorts,
  isOptionalPort,
  localizeAudio,
  RESERVED_PORT_IDS,
  type FlowDiagnostic,
  type FlowDocumentV1,
  type FlowNode,
  type LocalizedAudio,
  type LocalizedText,
} from '@d-contact/flow-engine';
import type { FlowEntryKind } from './api.js';
import { allNodes, outlineOrder } from './model.js';

export type FlowT = TFunction<'flows'>;

/** the label key of a step: COLLECT and CONDITION are named by their mode */
export function problemSummary(t: FlowT, errors: number, warnings: number): string {
  return `${t('count.errors', { count: errors })} · ${t('count.warnings', { count: warnings })}`;
}

export function nodeKind(node: FlowNode): string {
  if (node.type === 'COLLECT') return `COLLECT_${node.config.mode}`;
  if (node.type === 'CONDITION') return `CONDITION_${node.config.kind}`;
  if (node.type === 'PLAY' && node.config.audio) return 'PLAY_AUDIO';
  return node.type;
}

export function nodeTypeLabel(t: FlowT, node: FlowNode): string {
  return t(`node.${nodeKind(node)}` as never);
}

export function nodeName(t: FlowT, node: FlowNode): string {
  return node.label?.trim() || nodeTypeLabel(t, node);
}

export function localized(text: LocalizedText | undefined, language: string): string {
  if (!text) return '';
  const preferred = language.startsWith('en') ? text.en : text.th;
  return (preferred || text.th || text.en || '').trim();
}

export function portLabel(t: FlowT, node: FlowNode, portId: string, language: string): string {
  if (node.type === 'COLLECT' && node.config.mode === 'QUICK_REPLY') {
    const option = node.config.options.find((candidate) => candidate.portId === portId);
    if (option) return t('port.option', { label: localized(option.label, language) || portId });
  }
  if (node.type === 'COLLECT' && node.config.mode === 'MENU') {
    const option = node.config.options.find((candidate) => candidate.portId === portId);
    if (option)
      return option.label?.trim()
        ? t('port.key', { key: option.key, label: option.label.trim() })
        : t('port.keyOnly', { key: option.key });
  }
  if (node.type === 'COLLECT' && node.config.mode === 'DIGITS' && portId === 'noMatch')
    return t('port.digitsInvalid');
  if (node.type === 'CONDITION' && node.config.kind === 'EXPRESSION') {
    const branch = node.config.branches.find((candidate) => candidate.portId === portId);
    if (branch) return t('port.branch', { label: branch.label?.trim() || portId });
  }
  // #1331 the exits of a bot or an outside call
  if (node.type === 'BOT' || node.type === 'API')
    return t(`port.${node.type === 'BOT' ? 'bot' : 'api'}.${portId}` as never);
  if (node.type === 'CALLBACK') return t(`port.callback.${portId}` as never);
  if (node.type === 'VOICEMAIL') return t(`port.voicemail.${portId}` as never);
  if (node.type === 'TRANSFER') return t(`port.transfer.${portId}` as never);
  if (node.type === 'SUBFLOW') return t(`port.subflow.${portId}` as never);
  if (node.type === 'LOOKUP') return t(`port.lookup.${portId}` as never);
  if (node.type === 'SURVEY') return t(`port.survey.${portId}` as never);
  return (RESERVED_PORT_IDS as readonly string[]).includes(portId)
    ? t(`port.${portId}` as never)
    : portId;
}

/** the names of the files a caller of this language hears, in order */
function audioSummary(
  audio: LocalizedAudio | undefined,
  language: string,
  promptName: (id: string) => string,
): string {
  const clips = localizeAudio(audio, language.startsWith('en') ? 'en' : 'th');
  return clips.map((id) => promptName(id)).join(' + ');
}

export function nodeSummary(
  t: FlowT,
  node: FlowNode,
  language: string,
  promptName: (id: string) => string = () => '',
  /** #1372 6e the name of a published subflow by id; '' when it is not one */
  subflowName: (id: string) => string = () => '',
  /** #1372 6f the name of a data table by id; '' when there is none */
  tableName: (id: string) => string = () => '',
): string {
  switch (node.type) {
    case 'TRIGGER':
      return '';
    case 'PLAY':
      if (node.config.audio)
        return audioSummary(node.config.audio, language, promptName) || t('nodeSummary.noAudio');
      return localized(node.config.text, language) || t('nodeSummary.noText');
    case 'COLLECT':
      if (node.config.mode === 'MENU')
        return t('nodeSummary.menu', {
          keys: node.config.options.map((option) => option.key).join(', '),
          seconds: node.config.timeoutSec,
        });
      if (node.config.mode === 'DIGITS' && !node.config.assign) return t('nodeSummary.noVariable');
      return node.config.mode === 'QUICK_REPLY'
        ? t('nodeSummary.options', {
            count: node.config.options.length,
            minutes: Math.round(node.config.timeoutSec / 60),
          })
        : t('nodeSummary.text', { key: node.config.assign });
    case 'CONDITION':
      if (node.config.kind === 'EXPRESSION')
        return t('nodeSummary.branches', { count: node.config.branches.length });
      if (node.config.kind === 'BUSINESS_HOURS' && !node.config.scheduleId)
        return t('nodeSummary.noSchedule');
      return '';
    case 'SETVAR':
      return t('nodeSummary.assignments', { count: node.config.assignments.length });
    case 'BOT':
      if (!node.config.participantId) return t('nodeSummary.noBot');
      // a voice bot has no turns: its call lasts up to the session limit
      return node.config.maxTurns === undefined
        ? t('nodeSummary.botVoice', {
            minutes: Math.max(1, Math.round(node.config.sessionTimeoutSec / 60)),
          })
        : t('nodeSummary.bot', { count: node.config.maxTurns });
    case 'API':
      return node.config.connectionId
        ? `${node.config.method} ${node.config.path ?? '/'}`
        : t('nodeSummary.noEndpoint');
    case 'IDENTIFY': {
      const count = node.config.assign?.length ?? 0;
      return count ? t('nodeSummary.identify', { count }) : t('nodeSummary.identifyOnly');
    }
    case 'LOOKUP':
      if (!node.config.tableId) return t('nodeSummary.noTable');
      return tableName(node.config.tableId) || t('nodeSummary.tableMissing');
    case 'CALLBACK':
      return node.config.queueId ? '' : t('nodeSummary.noQueue');
    case 'VOICEMAIL':
      return node.config.queueId
        ? t('nodeSummary.voicemail', { seconds: node.config.maxSec })
        : t('nodeSummary.noQueue');
    case 'TRANSFER':
      // #1372 6d the number the caller goes to, as the Admin wrote it
      return node.config.number
        ? t('nodeSummary.transfer', { number: node.config.number })
        : t('nodeSummary.noNumber');
    case 'SURVEY':
      // #1372 6g how many are asked, and how long a customer is left alone after
      return node.config.samplePercent < 100
        ? t('nodeSummary.surveySample', {
            percent: node.config.samplePercent,
            days: node.config.suppressDays,
          })
        : t('nodeSummary.survey', { days: node.config.suppressDays });
    case 'SUBFLOW':
      if (!node.config.flowId) return t('nodeSummary.noSubflow');
      return subflowName(node.config.flowId) || t('nodeSummary.subflowMissing');
    case 'QUEUE':
      return 'value' in node.config.queue && !node.config.queue.value
        ? t('nodeSummary.noQueue')
        : '';
    case 'END':
      if (node.config.audio) return audioSummary(node.config.audio, language, promptName);
      return localized(node.config.text, language);
  }
}

/** every audio setting of a step; a file can be used more than once */
export function nodeAudio(node: FlowNode): LocalizedAudio[] {
  const of = (...values: (LocalizedAudio | undefined)[]) =>
    values.filter((value): value is LocalizedAudio => typeof value === 'object' && value !== null);
  switch (node.type) {
    case 'PLAY':
    case 'END':
      return of(node.config.audio);
    case 'COLLECT':
      return node.config.mode === 'MENU' || node.config.mode === 'DIGITS'
        ? of(node.config.audio, node.config.retryAudio)
        : [];
    case 'QUEUE':
      return of(node.config.waiting?.audio, node.config.waiting?.timeoutAudio);
    default:
      return [];
  }
}

function nodePrompts(node: FlowNode): string[] {
  return nodeAudio(node).flatMap((audio) => [...(audio.th ?? []), ...(audio.en ?? [])]);
}

export interface PlacedDiagnostic {
  diagnostic: FlowDiagnostic;
  /** the steps it belongs to; empty = the whole flow */
  nodeIds: string[];
  text: string;
}

/**
 * Translates diagnostics and places them on steps. Reference problems the server adds
 * (`references.queues.<id>`, `references.businessHours.<id>`, `references.prompts.<id>`) land on every step that
 * uses that queue, schedule or prompt file.
 */
export function placeDiagnostics(
  t: FlowT,
  document: FlowDocumentV1,
  diagnostics: readonly FlowDiagnostic[],
  language: string,
): PlacedDiagnostic[] {
  const order = outlineOrder(document);
  const nodes = allNodes(document);
  const placed = diagnostics.map((diagnostic): PlacedDiagnostic => {
    const reference = /^references\.(queues|businessHours|prompts)\.(.+)$/.exec(
      diagnostic.path ?? '',
    );
    if (reference) {
      const [, kind, id] = reference;
      const nodeIds = nodes
        .filter((node) =>
          kind === 'prompts'
            ? nodePrompts(node).some((prompt) => prompt.toLowerCase() === id!.toLowerCase())
            : kind === 'queues'
              ? (node.type === 'QUEUE' &&
                  (('value' in node.config.queue && node.config.queue.value === id) ||
                    node.config.fallbackQueueId === id)) ||
                (node.type === 'CONDITION' &&
                  node.config.kind === 'QUEUE_STATUS' &&
                  node.config.queueId === id)
              : node.type === 'CONDITION' &&
                node.config.kind === 'BUSINESS_HOURS' &&
                node.config.scheduleId === id,
        )
        .map((node) => node.nodeId);
      return {
        diagnostic,
        nodeIds,
        text: t(
          kind === 'queues'
            ? document.family === 'VOICE'
              ? 'diag.QUEUE_UNUSABLE_VOICE'
              : 'diag.QUEUE_UNUSABLE'
            : kind === 'prompts'
              ? 'diag.PROMPT_UNUSABLE'
              : 'diag.SCHEDULE_UNUSABLE',
        ),
      };
    }
    const variable =
      document.variables[Number(/^variables\[(\d+)\]/.exec(diagnostic.path ?? '')?.[1] ?? -1)];
    if (diagnostic.code === 'VARIABLE_INVALID' && variable)
      return {
        diagnostic,
        nodeIds: [],
        text: t(
          variable.sensitive && variable.showToAgent
            ? 'diag.VARIABLE_SENSITIVE_SHOWN'
            : 'diag.VARIABLE_INVALID',
          { name: variable.label?.trim() || variable.key },
        ),
      };
    const node = diagnostic.nodeId
      ? nodes.find((candidate) => candidate.nodeId === diagnostic.nodeId)
      : undefined;
    const known = [
      'PORT_UNCONNECTED',
      'NODE_UNREACHABLE',
      'FALLBACK_MISSING',
      'CYCLE_WITHOUT_WAIT',
      'TEXT_MISSING',
      'VARIABLE_UNDECLARED',
      'CONFIG_INVALID',
      'AUDIO_MISSING',
      'KEY_DUPLICATE',
      'PROMPT_LANGUAGE',
      'VARIABLE_TYPE_MISMATCH',
      'CUSTOMER_DATA_REPORTED',
    ];
    const text =
      diagnostic.code === 'PORT_UNCONNECTED' && node && diagnostic.portId
        ? t('diag.PORT_UNCONNECTED', { port: portLabel(t, node, diagnostic.portId, language) })
        : known.includes(diagnostic.code)
          ? t(`diag.${diagnostic.code}` as never)
          : t('diag.generic');
    return { diagnostic, nodeIds: diagnostic.nodeId ? [diagnostic.nodeId] : [], text };
  });
  const rank = (item: PlacedDiagnostic) =>
    (item.diagnostic.severity === 'error' ? 0 : 1) * 10_000 +
    (item.nodeIds.length === 0 ? -1 : order.indexOf(item.nodeIds[0]!));
  return placed.sort((a, b) => rank(a) - rank(b));
}

/** the exits of a step that are not connected yet */
export function openPorts(document: FlowDocumentV1, node: FlowNode): string[] {
  return outputPorts(node).filter(
    (portId) =>
      // #1372 6b an exit that may stay open is not missing anything
      !isOptionalPort(node, portId) &&
      !document.edges.some(
        (edge) => edge.source.nodeId === node.nodeId && edge.source.portId === portId,
      ),
  );
}

/** the colour of a channel on entry point chips */
export const ENTRY_CHIP: Readonly<Record<FlowEntryKind, string>> = {
  WEBCHAT_WIDGET: 'flows-chip-webchat',
  LINE_CHANNEL: 'flows-chip-line',
  VOICE_DESTINATION: 'flows-chip-voice',
};

export function formatTime(iso: string, language: string): string {
  return new Intl.DateTimeFormat(language.startsWith('en') ? 'en-GB' : 'th-TH', {
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(new Date(iso));
}

export function errorText(t: FlowT, error: unknown): string {
  const code = (error as { code?: string } | undefined)?.code;
  const known = [
    'NAME_TAKEN',
    'REVISION_CONFLICT',
    'DRAFT_EXISTS',
    'NO_DRAFT',
    'NOT_PUBLISHED',
    'NOT_PUBLISHABLE',
    'FAMILY_MISMATCH',
    'FORBIDDEN',
    'NOT_FOUND',
    'VALIDATION_FAILED',
    'CONFIG_BUSY',
    'SUBFLOW_NOT_BINDABLE',
  ];
  return code && known.includes(code) ? t(`error.${code}` as never) : t('error.generic');
}

/** #1372 6b what an exit that is not connected means: missing, or (for an optional exit) what happens instead */
export function unconnectedLabel(t: TFunction<'flows'>, node: FlowNode, portId: string): string {
  return isOptionalPort(node, portId) ? t('exits.optionalOpen') : t('exits.notConnected');
}
