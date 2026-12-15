/**
 * #1201 round 2: moving a flow between tenants or keeping a copy outside D-Contact.
 *
 * - export: a published or archived version as a JSON file, with the names of the queues, schedules
 *   and prompt files it points at (never the audio itself) so another tenant can map them
 * - import: always a new flow with the document as its draft; references the tenant does not have are
 *   mapped by the Admin (matched by name first) or left for the draft's problems list to show
 * - duplicate: the same document in a new flow; entry points stay with the original
 */
import {
  FLOW_FAMILIES,
  FLOW_LANGUAGES,
  FLOW_SCHEMA_VERSION,
  type FlowDocumentV1,
  type FlowLanguage,
} from '@d-contact/flow-engine';
import { nodeAudio } from './labels.js';

export const FLOW_EXPORT_FORMAT = 'D_CONTACT_FLOW_EXPORT_V1';
/** the server refuses documents above 512 KiB; a file with its wrapper may be a little larger */
export const FLOW_IMPORT_MAX_BYTES = 600 * 1024;

export type ReferenceKind = 'queue' | 'businessHours' | 'prompt';

export interface FlowReference {
  kind: ReferenceKind;
  /** lower-case uuid as the document has it */
  id: string;
  /** the name in the exporting tenant, when the file says */
  name: string | null;
  /** prompt files: the language of the first place it is used in */
  language?: FlowLanguage;
  nodeIds: string[];
}

export interface FlowExportFile {
  format: typeof FLOW_EXPORT_FORMAT;
  exportedAt: string;
  flow: { name: string; description: string; family: string; version: number };
  references: { kind: ReferenceKind; id: string; name: string }[];
  document: FlowDocumentV1;
}

type Slot = {
  kind: ReferenceKind;
  nodeId: string;
  language?: FlowLanguage;
  get(): string | undefined;
  set(id: string): void;
};

/** Every place a node points at a queue, a schedule or a prompt file; `set` writes into the given (copied) node. */
function slots(document: FlowDocumentV1): Slot[] {
  const out: Slot[] = [];
  for (const node of document.nodes) {
    const config = node.config as Record<string, unknown>;
    if (node.type === 'QUEUE') {
      const queue = config.queue as Record<string, unknown> | undefined;
      if (queue && typeof queue.value === 'string')
        out.push({
          kind: 'queue',
          nodeId: node.nodeId,
          get: () => queue.value as string,
          set: (id) => (queue.value = id),
        });
      if (typeof config.fallbackQueueId === 'string')
        out.push({
          kind: 'queue',
          nodeId: node.nodeId,
          get: () => config.fallbackQueueId as string,
          set: (id) => (config.fallbackQueueId = id),
        });
    }
    if (node.type === 'CONDITION' && config.kind === 'BUSINESS_HOURS')
      out.push({
        kind: 'businessHours',
        nodeId: node.nodeId,
        get: () => config.scheduleId as string,
        set: (id) => (config.scheduleId = id),
      });
    if (node.type === 'CONDITION' && config.kind === 'QUEUE_STATUS')
      out.push({
        kind: 'queue',
        nodeId: node.nodeId,
        get: () => config.queueId as string,
        set: (id) => (config.queueId = id),
      });
    for (const audio of nodeAudio(node))
      for (const language of FLOW_LANGUAGES) {
        const clips = audio[language] as string[] | undefined;
        if (!Array.isArray(clips)) continue;
        clips.forEach((clip, index) => {
          if (typeof clip !== 'string') return;
          out.push({
            kind: 'prompt',
            nodeId: node.nodeId,
            language,
            get: () => clips[index],
            set: (id) => (clips[index] = id),
          });
        });
      }
  }
  return out;
}

/** The queues, schedules and prompt files a document points at, one entry per distinct id. */
export function flowReferences(
  document: FlowDocumentV1,
  names: { kind: ReferenceKind; id: string; name: string }[] = [],
): FlowReference[] {
  const found = new Map<string, FlowReference>();
  for (const slot of slots(document)) {
    const id = slot.get()?.toLowerCase();
    if (!id) continue;
    const key = `${slot.kind}:${id}`;
    const entry = found.get(key) ?? {
      kind: slot.kind,
      id,
      name: names.find((n) => n.kind === slot.kind && n.id.toLowerCase() === id)?.name ?? null,
      ...(slot.language ? { language: slot.language } : {}),
      nodeIds: [],
    };
    if (!entry.nodeIds.includes(slot.nodeId)) entry.nodeIds.push(slot.nodeId);
    found.set(key, entry);
  }
  return [...found.values()];
}

/** A copy of the document with references replaced (`kind:oldId` → new id); unmapped ones stay. */
export function remapReferences(
  document: FlowDocumentV1,
  mapping: ReadonlyMap<string, string>,
): FlowDocumentV1 {
  const copy = structuredClone(document) as FlowDocumentV1;
  for (const slot of slots(copy)) {
    const id = slot.get()?.toLowerCase();
    const target = id ? mapping.get(`${slot.kind}:${id}`) : undefined;
    if (target) slot.set(target);
  }
  return copy;
}

export function buildExport(input: {
  name: string;
  description: string;
  version: number;
  document: FlowDocumentV1;
  queues: { id: string; name: string }[];
  businessHours: { id: string; name: string }[];
  prompts?: readonly { id: string; name: string }[];
  now?: Date;
}): FlowExportFile {
  const known = [
    ...input.queues.map((q) => ({ kind: 'queue' as const, id: q.id, name: q.name })),
    ...input.businessHours.map((s) => ({ kind: 'businessHours' as const, id: s.id, name: s.name })),
    ...(input.prompts ?? []).map((p) => ({ kind: 'prompt' as const, id: p.id, name: p.name })),
  ];
  return {
    format: FLOW_EXPORT_FORMAT,
    exportedAt: (input.now ?? new Date()).toISOString(),
    flow: {
      name: input.name,
      description: input.description,
      family: input.document.family,
      version: input.version,
    },
    references: flowReferences(input.document, known)
      .filter((ref) => ref.name !== null)
      .map((ref) => ({ kind: ref.kind, id: ref.id, name: ref.name! })),
    document: input.document,
  };
}

/** `flow-<name>-v<version>.json`, keeping letters of any script and dropping what file systems refuse. */
export function exportFileName(name: string, version: number): string {
  const base =
    name
      .normalize('NFC')
      .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ')
      .trim()
      .replace(/\s+/g, '-')
      .slice(0, 60) || 'flow';
  return `flow-${base}-v${version}.json`;
}

export type ImportProblem = 'tooLarge' | 'notJson' | 'format' | 'family' | 'schema';

export function parseImport(
  text: string,
  size: number,
): { ok: true; file: FlowExportFile } | { ok: false; problem: ImportProblem } {
  if (size > FLOW_IMPORT_MAX_BYTES) return { ok: false, problem: 'tooLarge' };
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, problem: 'notJson' };
  }
  const file = value as Partial<FlowExportFile> | null;
  if (!file || typeof file !== 'object' || file.format !== FLOW_EXPORT_FORMAT)
    return { ok: false, problem: 'format' };
  const document = file.document as Partial<FlowDocumentV1> | undefined;
  if (!document || typeof document !== 'object' || document.schemaVersion !== FLOW_SCHEMA_VERSION)
    return { ok: false, problem: 'schema' };
  if (!(FLOW_FAMILIES as readonly unknown[]).includes(document.family))
    return { ok: false, problem: 'family' };
  if (
    !Array.isArray(document.nodes) ||
    document.nodes.some((node) => !node?.config || typeof node.config !== 'object') ||
    !Array.isArray(document.edges) ||
    !document.trigger
  )
    return { ok: false, problem: 'schema' };
  const flow = (file.flow ?? {}) as Partial<FlowExportFile['flow']>;
  return {
    ok: true,
    file: {
      format: FLOW_EXPORT_FORMAT,
      exportedAt: typeof file.exportedAt === 'string' ? file.exportedAt : '',
      flow: {
        name: typeof flow.name === 'string' ? flow.name : '',
        description: typeof flow.description === 'string' ? flow.description : '',
        family: document.family!,
        version: typeof flow.version === 'number' ? flow.version : 0,
      },
      references: Array.isArray(file.references)
        ? file.references.filter(
            (ref): ref is FlowExportFile['references'][number] =>
              !!ref &&
              (['queue', 'businessHours', 'prompt'] as unknown[]).includes(ref.kind) &&
              typeof ref.id === 'string' &&
              typeof ref.name === 'string',
          )
        : [],
      document: document as FlowDocumentV1,
    },
  };
}

type PoolItem = { id: string; name: string; language?: FlowLanguage };

/** what the tenant has to point at */
export interface ReferencePools {
  queues: readonly PoolItem[];
  businessHours: readonly PoolItem[];
  prompts?: readonly PoolItem[];
}

export function poolOf(pools: ReferencePools, kind: ReferenceKind): readonly PoolItem[] {
  if (kind === 'queue') return pools.queues;
  return kind === 'businessHours' ? pools.businessHours : (pools.prompts ?? []);
}

/**
 * The starting mapping for an import: a reference the tenant has keeps its id; otherwise one option
 * with the same name (case and spacing ignored) is picked; anything else is left unmapped.
 */
export function suggestMapping(
  references: FlowReference[],
  options: ReferencePools,
): Map<string, string | null> {
  const norm = (value: string) => value.trim().replace(/\s+/g, ' ').toLocaleLowerCase();
  const result = new Map<string, string | null>();
  for (const ref of references) {
    const pool = poolOf(options, ref.kind);
    const same = pool.find((option) => option.id.toLowerCase() === ref.id);
    const named = ref.name ? pool.filter((option) => norm(option.name) === norm(ref.name!)) : [];
    // two prompt files may share a name, one per language
    const sameLanguage = named.filter((option) => option.language === ref.language);
    const byName = sameLanguage.length ? sameLanguage : named;
    result.set(
      `${ref.kind}:${ref.id}`,
      same ? same.id : byName.length === 1 ? byName[0]!.id : null,
    );
  }
  return result;
}

/** `text` cut to `max` characters at the end of a word (Thai has no spaces), never mid-word if avoidable. */
export function clipName(text: string, max: number): string {
  const clean = text.trim();
  if (clean.length <= max) return clean;
  let end = 0;
  for (const part of new Intl.Segmenter(undefined, { granularity: 'word' }).segment(clean)) {
    const next = part.index + part.segment.length;
    if (next > max) break;
    end = next;
  }
  return (end > 0 ? clean.slice(0, end) : clean.slice(0, max)).trim();
}

/**
 * A name not used by `taken`: `base`, then `base (2)`, `base (3)` … within 80 characters. A suffix such
 * as " (copy)" is kept whole and the base is cut at a word end to make room for it.
 */
export function freeName(
  base: string,
  taken: readonly string[],
  options: { suffix?: string; fallback: string },
): string {
  const used = new Set(taken.map((name) => name.toLocaleLowerCase()));
  const tail = options.suffix ?? '';
  const make = (counter: string) => {
    const room = 80 - tail.length - counter.length;
    const head = clipName(base, room) || clipName(options.fallback, room);
    return `${head}${tail}${counter}`;
  };
  const first = make('');
  if (!used.has(first.toLocaleLowerCase())) return first;
  for (let n = 2; n < 1000; n += 1) {
    const candidate = make(` (${n})`);
    if (!used.has(candidate.toLocaleLowerCase())) return candidate;
  }
  return first;
}
