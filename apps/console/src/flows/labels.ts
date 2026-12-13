/**
 * #1201: names the Designer shows for steps, exits and diagnostics. The compiler's own messages are English
 * for engineers; the screen translates from the code and keeps the message under "technical details".
 */
import type { TFunction } from 'i18next';
import {
  outputPorts,
  RESERVED_PORT_IDS,
  type FlowDiagnostic,
  type FlowDocumentV1,
  type FlowNode,
  type LocalizedText,
} from '@d-contact/flow-engine';
import { allNodes, outlineOrder } from './model.js';

export type FlowT = TFunction<'flows'>;

/** the label key of a step: COLLECT and CONDITION are named by their mode */
export function problemSummary(t: FlowT, errors: number, warnings: number): string {
  return `${t('count.errors', { count: errors })} · ${t('count.warnings', { count: warnings })}`;
}

export function nodeKind(node: FlowNode): string {
  if (node.type === 'COLLECT') return `COLLECT_${node.config.mode}`;
  if (node.type === 'CONDITION') return `CONDITION_${node.config.kind}`;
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
  if (node.type === 'CONDITION' && node.config.kind === 'EXPRESSION') {
    const branch = node.config.branches.find((candidate) => candidate.portId === portId);
    if (branch) return t('port.branch', { label: branch.label?.trim() || portId });
  }
  return (RESERVED_PORT_IDS as readonly string[]).includes(portId)
    ? t(`port.${portId}` as never)
    : portId;
}

export function nodeSummary(t: FlowT, node: FlowNode, language: string): string {
  switch (node.type) {
    case 'TRIGGER':
      return '';
    case 'PLAY':
      return localized(node.config.text, language) || t('nodeSummary.noText');
    case 'COLLECT':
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
    case 'QUEUE':
      return 'value' in node.config.queue && !node.config.queue.value
        ? t('nodeSummary.noQueue')
        : '';
    case 'END':
      return localized(node.config.text, language);
  }
}

export interface PlacedDiagnostic {
  diagnostic: FlowDiagnostic;
  /** the steps it belongs to; empty = the whole flow */
  nodeIds: string[];
  text: string;
}

/**
 * Translates diagnostics and places them on steps. Reference problems the server adds
 * (`references.queues.<id>`, `references.businessHours.<id>`) land on every step that uses that queue or schedule.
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
    const reference = /^references\.(queues|businessHours)\.(.+)$/.exec(diagnostic.path ?? '');
    if (reference) {
      const [, kind, id] = reference;
      const nodeIds = nodes
        .filter((node) =>
          kind === 'queues'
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
        text: t(kind === 'queues' ? 'diag.QUEUE_UNUSABLE' : 'diag.SCHEDULE_UNUSABLE'),
      };
    }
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
      !document.edges.some(
        (edge) => edge.source.nodeId === node.nodeId && edge.source.portId === portId,
      ),
  );
}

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
  ];
  return code && known.includes(code) ? t(`error.${code}` as never) : t('error.generic');
}
