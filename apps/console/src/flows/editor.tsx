/**
 * #1201: the Flow editor — header, outline/variables, canvas, problems dock and the step panel.
 *
 * - the document is `opened version + commands`; unsaved commands are kept in sessionStorage per version, so
 *   a reload or a failed save loses nothing, and leaving with unsaved changes asks first
 * - a published or retired version opens read-only; "create draft from this version" and roll back are the
 *   ways forward (ADR-042 §5.3)
 * - problems come from the same compiler the API runs, plus the reference checks of the last save
 *   (queues and schedules that must exist and be active)
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type MutableRefObject,
} from 'react';
import { useTranslation } from '@d-contact/i18n/react';
import {
  compileFlow,
  outputPorts,
  isOptionalPort,
  type FlowDiagnostic,
  type FlowDocumentV1,
  type FlowStepNodeType,
  type FlowVariableDeclaration,
  type FlowVariableType,
} from '@d-contact/flow-engine';
import {
  Badge,
  Button,
  Checkbox,
  Dialog,
  SearchField,
  Select,
  Tab,
  TabList,
  TabPanel,
  Tabs,
  TextField,
  toastQueue,
} from '@d-contact/ui-react';
import {
  FlowApiError,
  type FlowApi,
  type FlowSummary,
  type FlowVersionDetail,
  type FlowVersionSummary,
} from './api.js';
import { FlowCanvas, NodeIcon, type CanvasHandle } from './canvas.js';
import {
  autoLayout,
  edgeFrom,
  editorDocument,
  editorReducer,
  findNode,
  initialEditor,
  isDirty,
  outlineOrder,
  contractRole,
  paletteFor,
  type ContractRole,
  type FlowCommand,
} from './model.js';
import {
  errorText,
  formatTime,
  nodeKind,
  nodeName,
  nodeTypeLabel,
  openPorts,
  placeDiagnostics,
  portLabel,
  unconnectedLabel,
  problemSummary,
  type PlacedDiagnostic,
} from './labels.js';
import { flowsHref } from './flows-page.js';
import { RunsPanel } from './runs-panel.js';
import { SimulatorPanel } from './simulator-panel.js';
import { simTrail, type FlowTrail, type SimSession } from './simulator.js';
import { PromptLibraryProvider, usePromptLibrary } from './prompt-library.js';
import { PropertiesPanel, type OptionsState } from './properties.js';
import { DuplicateFlowDialog } from './transfer-dialogs.js';
import { buildExport, exportFileName } from './transfer.js';

const RECOVERY_PREFIX = 'dc.flows.recovery';
const VARIABLE_KEY = /^[a-z][A-Za-z0-9_]{0,39}$/;

type Loaded = {
  canEdit: boolean;
  flow: FlowSummary;
  versions: FlowVersionSummary[];
  version: FlowVersionDetail;
};

type LoadState =
  | { status: 'loading' }
  | { status: 'error'; notFound: boolean; forbidden: boolean }
  | ({ status: 'ready' } & Loaded);

function recoveryKey(flowId: string, version: FlowVersionSummary) {
  return `${RECOVERY_PREFIX}:${flowId}:${version.id}:${version.updatedAt}`;
}

function clearRecovery(flowId: string) {
  for (let index = window.sessionStorage.length - 1; index >= 0; index--) {
    const key = window.sessionStorage.key(index);
    if (key?.startsWith(`${RECOVERY_PREFIX}:${flowId}:`)) window.sessionStorage.removeItem(key);
  }
}

/** which version to open: the one asked for, else the draft, else the live one, else the newest */
function pickVersion(versions: FlowVersionSummary[], wanted?: string) {
  return (
    versions.find((version) => version.id === wanted) ??
    versions.find((version) => version.status === 'DRAFT') ??
    versions.find((version) => version.status === 'PUBLISHED') ??
    versions[0]
  );
}

/**
 * #1187 U7.2: set while the editor holds unsaved changes. The page asks it before it closes the editor from outside
 * (Back, the menu search); `run` happens only when the user agrees.
 */
export type LeaveGuard = MutableRefObject<((run: () => void) => void) | null>;

export function FlowEditor({
  api,
  flowId,
  onBack,
  onOpenEntries,
  onOpenHours,
  onOpenPrompts,
  onOpenFlow,
  leaveGuard,
}: {
  api: FlowApi;
  flowId: string;
  onBack: () => void;
  onOpenEntries: () => void;
  onOpenHours: () => void;
  onOpenPrompts: () => void;
  onOpenFlow: (flowId: string) => void;
  leaveGuard: LeaveGuard;
}) {
  const { t } = useTranslation('flows');
  const [state, setState] = useState<LoadState>({ status: 'loading' });
  const [options, setOptions] = useState<OptionsState>({ status: 'loading' });
  // a chat opened from the results of another version: the next editor shows it again
  const carriedRun = useRef<string | null>(null);

  const load = useCallback(
    async (wanted?: string) => {
      try {
        const detail = await api.detail(flowId);
        const pick = pickVersion(detail.versions, wanted);
        if (!pick) throw Object.assign(new Error('no version'), { status: 404 });
        const version = await api.version(flowId, pick.id);
        setState({ status: 'ready', ...detail, version });
      } catch (error) {
        const status = (error as { status?: number }).status;
        setState({ status: 'error', notFound: status === 404, forbidden: status === 403 });
      }
    },
    [api, flowId],
  );
  const loadOptions = useCallback(() => {
    setOptions({ status: 'loading' });
    api.options().then(
      (result) => setOptions({ status: 'ready', options: result }),
      () => setOptions({ status: 'error' }),
    );
  }, [api]);
  useEffect(() => {
    void load();
    loadOptions();
  }, [load, loadOptions]);

  if (state.status === 'loading')
    return (
      <main className="flow-editor flow-editor-loading" aria-busy="true">
        <div className="flows-skeleton">
          {Array.from({ length: 6 }, (_, index) => (
            <span key={index} />
          ))}
        </div>
      </main>
    );
  if (state.status === 'error')
    return (
      <main className="flows-page">
        <section className="flows-notice" role="alert">
          <h1 id="flows-page-title" tabIndex={-1}>
            {state.forbidden
              ? t('forbidden.title')
              : state.notFound
                ? t('error.NOT_FOUND')
                : t('editor.loadFailed')}
          </h1>
          <div className="flows-notice-actions">
            <Button onPress={onBack}>{t('editor.back')}</Button>
            {!state.notFound && !state.forbidden ? (
              <Button onPress={() => void load()}>{t('error.retry')}</Button>
            ) : null}
          </div>
        </section>
      </main>
    );
  return (
    <PromptLibraryProvider api={api.prompts} enabled={state.flow.family === 'VOICE'}>
      <EditorBody
        key={`${state.version.id}:${state.version.updatedAt}`}
        api={api}
        loaded={state}
        options={options}
        onReload={(wanted) => load(wanted)}
        takeCarriedRun={() => {
          const runId = carriedRun.current;
          carriedRun.current = null;
          return runId;
        }}
        onCarryRun={(runId) => {
          carriedRun.current = runId;
        }}
        onRetryOptions={loadOptions}
        onBack={onBack}
        onOpenEntries={onOpenEntries}
        onOpenHours={onOpenHours}
        onOpenPrompts={onOpenPrompts}
        onOpenFlow={onOpenFlow}
        leaveGuard={leaveGuard}
      />
    </PromptLibraryProvider>
  );
}

type PendingLeave = { run: () => void } | null;

function EditorBody({
  api,
  loaded,
  options,
  onReload,
  takeCarriedRun,
  onCarryRun,
  onRetryOptions,
  onBack,
  onOpenEntries,
  onOpenHours,
  onOpenPrompts,
  onOpenFlow,
  leaveGuard,
}: {
  api: FlowApi;
  loaded: Loaded;
  options: OptionsState;
  onReload: (wanted?: string) => Promise<void>;
  takeCarriedRun: () => string | null;
  onCarryRun: (runId: string | null) => void;
  onRetryOptions: () => void;
  onBack: () => void;
  onOpenEntries: () => void;
  onOpenHours: () => void;
  onOpenPrompts: () => void;
  onOpenFlow: (flowId: string) => void;
  leaveGuard: LeaveGuard;
}) {
  const { t, i18n } = useTranslation('flows');
  const library = usePromptLibrary();
  const { flow, versions, version, canEdit } = loaded;
  const flowId = flow.id;
  const isDraft = version.status === 'DRAFT';
  const readOnly = !canEdit || !isDraft;
  const draftVersion = versions.find((candidate) => candidate.status === 'DRAFT');
  const liveVersion = versions.find((candidate) => candidate.status === 'PUBLISHED');
  const [updatedAt, setUpdatedAt] = useState(version.updatedAt);
  const storageKey = recoveryKey(flowId, { ...version, updatedAt });

  const [editor, dispatch] = useReducer(editorReducer, version.document, (base) => {
    const state = initialEditor(base);
    if (readOnly) return state;
    try {
      const stored = window.sessionStorage.getItem(storageKey);
      const commands = stored ? (JSON.parse(stored) as FlowCommand[]) : [];
      return commands.length ? { ...state, commands } : state;
    } catch {
      return state;
    }
  });
  const document = useMemo(() => editorDocument(editor), [editor]);
  const dirty = isDirty(editor);
  const [serverDiagnostics, setServerDiagnostics] = useState<FlowDiagnostic[]>(version.diagnostics);
  const [saving, setSaving] = useState(false);
  const [savedAt, setSavedAt] = useState<string | null>(null);
  const [saveProblem, setSaveProblem] = useState<'failed' | 'conflict' | 'forbidden' | null>(null);
  const [leftTab, setLeftTab] = useState<'outline' | 'variables'>('outline');
  const [leftHidden, setLeftHidden] = useState(
    () => window.localStorage.getItem('dc.flows.leftHidden') === '1',
  );
  const [dockOpen, setDockOpen] = useState(false);
  const [palette, setPalette] = useState<{ nodeId: string; portId?: string } | null>(null);
  const [publishing, setPublishing] = useState<
    { kind: 'publish' } | { kind: 'rollback'; version: FlowVersionSummary } | null
  >(null);
  const [renaming, setRenaming] = useState(false);
  const [entriesOpen, setEntriesOpen] = useState(false);
  const [discarding, setDiscarding] = useState(false);
  const [pendingLeave, setPendingLeave] = useState<PendingLeave>(null);
  const [announcement, setAnnouncement] = useState('');
  // opened from a link, an import or a copy while still loading: focus was lost, so start at the title
  useEffect(() => {
    if (window.document.activeElement === window.document.body)
      window.document.getElementById('flows-page-title')?.focus();
  }, []);
  const [simOpen, setSimOpen] = useState(false);
  const simButton = useRef<HTMLSpanElement>(null);
  const simClosing = useRef(false);
  // closing the panel gives focus back to the button that opened it
  useEffect(() => {
    if (simOpen || !simClosing.current) return;
    simClosing.current = false;
    const timer = window.setTimeout(() => simButton.current?.querySelector('button')?.focus(), 0);
    return () => window.clearTimeout(timer);
  }, [simOpen]);
  const [sim, setSim] = useState<{ session: SimSession; document: FlowDocumentV1 } | null>(null);
  const [initialRun] = useState(takeCarriedRun);
  const [runsOpen, setRunsOpen] = useState(initialRun !== null);
  const runsButton = useRef<HTMLSpanElement>(null);
  const runsClosing = useRef(false);
  useEffect(() => {
    if (runsOpen || !runsClosing.current) return;
    runsClosing.current = false;
    const timer = window.setTimeout(() => runsButton.current?.querySelector('button')?.focus(), 0);
    return () => window.clearTimeout(timer);
  }, [runsOpen]);
  const [runTrail, setRunTrail] = useState<FlowTrail | null>(null);
  const simulated = useMemo(() => (simOpen && sim ? simTrail(sim.session) : null), [simOpen, sim]);
  const trail = simOpen ? simulated : runsOpen ? runTrail : null;
  const canvas = useRef<CanvasHandle>(null);
  const [duplicating, setDuplicating] = useState(false);
  // a dialog that closes gives focus back to what opened it (a button, a step on the canvas, an outline row)
  const anyDialog =
    duplicating ||
    palette !== null ||
    publishing !== null ||
    renaming ||
    entriesOpen ||
    discarding ||
    pendingLeave !== null;
  const opener = useRef<HTMLElement | null>(null);
  const selectedRef = useRef<string | null>(null);
  const dialogWasOpen = useRef(false);
  useEffect(() => {
    if (anyDialog && !dialogWasOpen.current) {
      const active = window.document.activeElement;
      opener.current =
        active instanceof HTMLElement && active !== window.document.body ? active : null;
    }
    if (!anyDialog && dialogWasOpen.current) {
      const target = opener.current;
      requestAnimationFrame(() => {
        const active = window.document.activeElement;
        if (active && active !== window.document.body) return;
        if (target?.isConnected) target.focus();
        else if (selectedRef.current) canvas.current?.focusNode(selectedRef.current);
      });
    }
    dialogWasOpen.current = anyDialog;
  }, [anyDialog]);
  const root = useRef<HTMLElement>(null);
  const [height, setHeight] = useState<number | null>(null);
  // the editor fills the window below wherever the shell places it (top bar, breadcrumb)
  useLayoutEffect(() => {
    const measure = () => {
      const element = root.current;
      if (!element) return;
      const scroller = element.closest('main:not(.flow-editor)') ?? window.document.documentElement;
      const top = element.getBoundingClientRect().top + (scroller as HTMLElement).scrollTop;
      setHeight(Math.max(560, window.innerHeight - top));
    };
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, []);
  const recovered = useRef(editor.commands.length > 0);

  useEffect(() => {
    if (recovered.current) {
      recovered.current = false;
      toastQueue.add({ title: t('editor.recovered'), tone: 'info' }, { timeout: 6000 });
    }
    if (!isDraft) setAnnouncement(t('editor.viewing', { version: version.version }));
  }, [isDraft, t, version.version]);

  // keep unsaved commands in this tab
  useEffect(() => {
    if (readOnly) return;
    if (editor.commands.length)
      window.sessionStorage.setItem(storageKey, JSON.stringify(editor.commands));
    else window.sessionStorage.removeItem(storageKey);
  }, [editor.commands, readOnly, storageKey]);

  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);
  useEffect(() => {
    if (!dirty) return;
    leaveGuard.current = (run) => setPendingLeave({ run });
    return () => {
      leaveGuard.current = null;
    };
  }, [dirty, leaveGuard]);

  // problems: the local compile, plus the reference checks the server made at the last save
  const placed = useMemo(() => {
    const local = compileFlow(document).diagnostics;
    const references = serverDiagnostics.filter((d) => d.path?.startsWith('references.'));
    return placeDiagnostics(t, document, [...local, ...references], i18n.language);
  }, [document, serverDiagnostics, t, i18n.language]);
  const errors = placed.filter((item) => item.diagnostic.severity === 'error').length;
  const warnings = placed.length - errors;
  const problemsByNode = useMemo(() => {
    const counts = new Map<string, number>();
    for (const item of placed)
      for (const nodeId of item.nodeIds) counts.set(nodeId, (counts.get(nodeId) ?? 0) + 1);
    return counts;
  }, [placed]);
  const previousErrors = useRef(errors);
  useEffect(() => {
    setAnnouncement(problemSummary(t, errors, warnings));
  }, [errors, warnings, t]);

  selectedRef.current = editor.selectedNodeId;
  const selected = editor.selectedNodeId
    ? (findNode(document, editor.selectedNodeId) ?? null)
    : null;
  const command = useCallback(
    (next: FlowCommand) => {
      if (readOnly) return;
      dispatch({ type: 'command', command: next });
    },
    [readOnly],
  );
  const select = useCallback((nodeId: string | null) => dispatch({ type: 'select', nodeId }), []);
  const selectAndReveal = (nodeId: string) => {
    select(nodeId);
    canvas.current?.focusNode(nodeId);
  };

  const save = useCallback(async (): Promise<boolean> => {
    if (readOnly || saving) return false;
    setSaving(true);
    setSaveProblem(null);
    try {
      const result = await api.saveDraft(flowId, { document, expectedUpdatedAt: updatedAt });
      clearRecovery(flowId);
      setServerDiagnostics(result.diagnostics);
      setSavedAt(result.updatedAt);
      setUpdatedAt(result.updatedAt);
      // the saved document becomes the new base; selection and the canvas view stay
      dispatch({ type: 'saved', base: document });
      setSaving(false);
      const newErrors = result.diagnostics.filter((d) => d.severity === 'error').length;
      if (newErrors > previousErrors.current) setDockOpen(true);
      previousErrors.current = newErrors;
      return true;
    } catch (error) {
      setSaving(false);
      const failure = error as { code?: string; status?: number };
      setSaveProblem(
        failure.code === 'REVISION_CONFLICT'
          ? 'conflict'
          : failure.status === 403
            ? 'forbidden'
            : 'failed',
      );
      return false;
    }
  }, [api, document, flowId, readOnly, saving, updatedAt]);

  const guard = (run: () => void) => (dirty ? setPendingLeave({ run }) : run());
  const exportVersion = () => {
    if (options.status === 'loading') return;
    // without the tenant's lists the file still works; it only lacks the names of what it points at
    const lists = options.status === 'ready' ? options.options : { queues: [], businessHours: [] };
    const file = buildExport({
      name: flow.name,
      description: flow.description,
      version: version.version,
      document: version.document,
      queues: lists.queues,
      businessHours: lists.businessHours,
      prompts: library.prompts,
    });
    const url = URL.createObjectURL(
      new Blob([JSON.stringify(file, null, 2)], { type: 'application/json' }),
    );
    const link = window.document.createElement('a');
    link.href = url;
    link.download = exportFileName(flow.name, version.version);
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 0);
    toastQueue.add(
      { title: t('transfer.exported', { version: version.version }), tone: 'success' },
      { timeout: 4000 },
    );
  };

  // editor-wide keys: save, undo, redo
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const mod = event.metaKey || event.ctrlKey;
      if (!mod) return;
      const typing = (event.target as HTMLElement | null)?.closest(
        'input, textarea, [contenteditable]',
      );
      if (event.key.toLowerCase() === 's') {
        event.preventDefault();
        void save();
      } else if (event.key.toLowerCase() === 'z' && !typing && !readOnly) {
        event.preventDefault();
        dispatch({ type: event.shiftKey ? 'redo' : 'undo' });
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [save, readOnly]);

  const createDraftFrom = async () => {
    try {
      const draft = await api.createDraft(flowId, version.id);
      toastQueue.add(
        { title: t('editor.draftCreated', { version: draft.version }), tone: 'success' },
        { timeout: 4000 },
      );
      await onReload(draft.id);
    } catch (error) {
      toastQueue.add({ title: errorText(t, error), tone: 'critical' }, { timeout: 6000 });
    }
  };

  const statusTone = isDraft ? 'info' : version.status === 'PUBLISHED' ? 'success' : 'neutral';
  const reachable = useMemo(() => {
    const seen = new Set<string>();
    const visit = (nodeId: string) => {
      if (seen.has(nodeId)) return;
      const node = findNode(document, nodeId);
      if (!node) return;
      seen.add(nodeId);
      for (const portId of outputPorts(node)) {
        const target = edgeFrom(document, nodeId, portId)?.target.nodeId;
        if (target) visit(target);
      }
    };
    visit(document.trigger.nodeId);
    return seen;
  }, [document]);

  return (
    <main ref={root} className="flow-editor" style={height ? { height } : undefined}>
      <header className="flow-editor-head">
        <div className="flow-editor-title">
          <a
            href={flowsHref({ section: 'flows', flowId: null })}
            className="flow-back"
            onClick={(event) => {
              event.preventDefault();
              guard(onBack);
            }}
          >
            ← {t('editor.back')}
          </a>
          <h1 id="flows-page-title" tabIndex={-1} title={flow.name}>
            {flow.name}
          </h1>
          {canEdit ? (
            <Button
              size="sm"
              variant="ghost"
              aria-label={t('editor.rename')}
              onPress={() => setRenaming(true)}
            >
              ✎
            </Button>
          ) : null}
          <Badge tone={statusTone}>{t(`status.${version.status}`)}</Badge>
          <Select
            aria-label={t('editor.version')}
            className="flow-version-picker"
            selectedKey={version.id}
            onSelectionChange={(key) => {
              if (key !== version.id) guard(() => void onReload(String(key)));
            }}
            options={versions.map((candidate) => ({
              id: candidate.id,
              label: t('editor.versionOption', {
                version: candidate.version,
                status: t(`status.${candidate.status}`),
              }),
            }))}
          />
          {flow.kind === 'SUBFLOW' ? (
            // #1372 6e a subflow has no entry point; it shows who calls it instead
            <span className="flows-muted">
              {flow.callers?.length
                ? t('list.usedByNames', {
                    count: flow.callers.length,
                    flows: flow.callers.map((caller) => caller.name).join(', '),
                  })
                : t('list.unused')}
            </span>
          ) : (
            <Button size="sm" variant="ghost" onPress={() => setEntriesOpen(true)}>
              {flow.entries.length
                ? t('editor.entries.count', { count: flow.entries.length })
                : t('editor.entries.none')}
            </Button>
          )}
          {!isDraft ? (
            <Button
              size="sm"
              variant="ghost"
              isDisabled={options.status === 'loading'}
              onPress={exportVersion}
            >
              {t('transfer.export')}
            </Button>
          ) : null}
          {canEdit ? (
            <Button size="sm" variant="ghost" onPress={() => setDuplicating(true)}>
              {t('transfer.duplicate')}
            </Button>
          ) : null}
        </div>
        {!readOnly ? (
          <div className="flow-editor-actions">
            <Button
              size="sm"
              variant="ghost"
              aria-label={t('editor.undo')}
              isDisabled={editor.commands.length === 0}
              onPress={() => dispatch({ type: 'undo' })}
            >
              ↶
            </Button>
            <Button
              size="sm"
              variant="ghost"
              aria-label={t('editor.redo')}
              isDisabled={editor.undone.length === 0}
              onPress={() => dispatch({ type: 'redo' })}
            >
              ↷
            </Button>
            <span className="flow-save-state" role="status">
              {saving
                ? t('editor.saving')
                : dirty
                  ? t('editor.unsaved', { count: editor.commands.length })
                  : savedAt
                    ? t('editor.saved', { time: formatTime(savedAt, i18n.language) })
                    : ''}
            </span>
            <Button
              size="sm"
              onPress={() => {
                setDockOpen(true);
                if (dirty) void save();
              }}
            >
              {t('editor.validate')}
            </Button>
            <Button size="sm" isDisabled={!dirty || saving} onPress={() => void save()}>
              {t('editor.save')}
            </Button>
            {liveVersion ? (
              <Button size="sm" variant="ghost" onPress={() => setDiscarding(true)}>
                {t('editor.discardDraft')}
              </Button>
            ) : null}
            <Button variant="primary" size="sm" onPress={() => setPublishing({ kind: 'publish' })}>
              {t('editor.publish')}
            </Button>
          </div>
        ) : null}
      </header>
      {readOnly ? (
        <div className="flow-readonly" role="note">
          <span>
            {!canEdit
              ? t('editor.readOnly.viewer')
              : version.status === 'ARCHIVED'
                ? t('editor.readOnly.archived')
                : draftVersion
                  ? t('editor.readOnly.hasDraft', { version: draftVersion.version })
                  : t('editor.readOnly.published')}
          </span>
          {canEdit && draftVersion ? (
            <Button size="sm" onPress={() => void onReload(draftVersion.id)}>
              {t('editor.openDraft')}
            </Button>
          ) : canEdit ? (
            <Button size="sm" onPress={() => void createDraftFrom()}>
              {t('editor.createDraftFrom')}
            </Button>
          ) : null}
          {canEdit && version.status === 'ARCHIVED' ? (
            <Button size="sm" onPress={() => setPublishing({ kind: 'rollback', version })}>
              {t('editor.rollback')}
            </Button>
          ) : null}
        </div>
      ) : null}
      {saveProblem ? (
        <div
          className={`flow-readonly ${saveProblem === 'conflict' ? 'flow-attention' : 'flow-critical'}`}
          role="alert"
        >
          <span>
            {saveProblem === 'conflict'
              ? t('editor.conflict')
              : saveProblem === 'forbidden'
                ? t('error.FORBIDDEN')
                : t('editor.saveFailed')}
          </span>
          {saveProblem === 'conflict' ? (
            <Button
              size="sm"
              onPress={() => {
                clearRecovery(flowId);
                void onReload(version.id);
              }}
            >
              {t('editor.reloadDraft')}
            </Button>
          ) : saveProblem === 'failed' ? (
            <Button size="sm" onPress={() => void save()}>
              {t('error.retry')}
            </Button>
          ) : null}
        </div>
      ) : null}
      <p className="flows-visually-hidden" aria-live="polite">
        {announcement}
      </p>
      <div className={`flow-editor-body${leftHidden ? ' flow-left-hidden' : ''}`}>
        <aside className="flow-panel flow-panel-left" aria-label={t('panel.outline')}>
          <Button
            size="sm"
            variant="ghost"
            className="flow-left-toggle"
            aria-label={leftHidden ? t('editor.showLeft') : t('editor.hideLeft')}
            aria-expanded={!leftHidden}
            onPress={() => {
              window.localStorage.setItem('dc.flows.leftHidden', leftHidden ? '0' : '1');
              setLeftHidden(!leftHidden);
            }}
          >
            {leftHidden ? '»' : '«'}
          </Button>
          {leftHidden ? null : (
            <Tabs
              selectedKey={leftTab}
              onSelectionChange={(key) => setLeftTab(key as 'outline' | 'variables')}
              className="flow-panel-tabs"
            >
              <TabList aria-label={t('panel.outline')}>
                <Tab id="outline">{t('panel.outline')}</Tab>
                <Tab id="variables">{t('panel.variables')}</Tab>
              </TabList>
              <TabPanel id="outline" className="flow-panel-body">
                <Outline
                  document={document}
                  selectedNodeId={editor.selectedNodeId}
                  readOnly={readOnly}
                  problems={problemsByNode}
                  reachable={reachable}
                  onSelect={selectAndReveal}
                  onAdd={() =>
                    setPalette({ nodeId: editor.selectedNodeId ?? document.trigger.nodeId })
                  }
                  onRemove={(nodeId) => command({ type: 'REMOVE_NODE', nodeId })}
                  onAddAfter={(nodeId) => setPalette({ nodeId })}
                />
              </TabPanel>
              <TabPanel id="variables" className="flow-panel-body">
                <Variables document={document} readOnly={readOnly} onCommand={command} />
              </TabPanel>
            </Tabs>
          )}
        </aside>
        <section className="flow-center" aria-label={t('canvas.label')}>
          <div className="flow-canvas-actions">
            {!readOnly ? (
              <Button
                size="sm"
                onPress={() =>
                  setPalette({ nodeId: editor.selectedNodeId ?? document.trigger.nodeId })
                }
              >
                {t('panel.addNode')}
              </Button>
            ) : null}
            <span ref={simButton} className="flow-sim-toggle">
              <Button
                size="sm"
                variant={simOpen ? 'primary' : 'secondary'}
                aria-pressed={simOpen}
                onPress={() => {
                  setRunsOpen(false);
                  setSimOpen(!simOpen);
                }}
              >
                {t('sim.open')}
              </Button>
            </span>
            <span ref={runsButton} className="flow-sim-toggle">
              <Button
                size="sm"
                variant={runsOpen ? 'primary' : 'secondary'}
                aria-pressed={runsOpen}
                onPress={() => {
                  setSimOpen(false);
                  setRunsOpen(!runsOpen);
                }}
              >
                {t('runs.open')}
              </Button>
            </span>
            {!readOnly ? (
              <Button
                size="sm"
                variant="ghost"
                onPress={() =>
                  command({
                    type: 'LAYOUT',
                    positions: Object.fromEntries(autoLayout({ ...document, layout: {} })),
                  })
                }
              >
                {t('canvas.layout')}
              </Button>
            ) : null}
          </div>
          <FlowCanvas
            ref={canvas}
            document={document}
            selectedNodeId={editor.selectedNodeId}
            readOnly={readOnly}
            problems={problemsByNode}
            onSelect={(nodeId) => select(nodeId)}
            onCommand={command}
            onAddAfter={(nodeId) => setPalette({ nodeId })}
            trail={trail}
            subflowName={(id) =>
              (options.status === 'ready'
                ? options.options.subflows?.find((subflow) => subflow.id === id.toLowerCase())?.name
                : undefined) ?? ''
            }
            tableName={(id) =>
              (options.status === 'ready'
                ? options.options.dataTables?.find((table) => table.id === id.toLowerCase())?.name
                : undefined) ?? ''
            }
          />
          <Problems
            open={dockOpen}
            onToggle={() => setDockOpen(!dockOpen)}
            placed={placed}
            errors={errors}
            warnings={warnings}
            document={document}
            onGoTo={(nodeId) => selectAndReveal(nodeId)}
          />
        </section>
        {runsOpen && !simOpen ? (
          <RunsPanel
            api={api}
            flowId={flowId}
            document={document}
            shownVersion={version}
            versions={versions}
            entries={flow.entries}
            onTrail={setRunTrail}
            onGoTo={selectAndReveal}
            initialRunId={initialRun}
            onOpenVersion={(versionId, runId) =>
              guard(() => {
                onCarryRun(runId);
                void onReload(versionId);
              })
            }
            onClose={() => {
              runsClosing.current = true;
              setRunsOpen(false);
            }}
          />
        ) : simOpen ? (
          <SimulatorPanel
            api={api}
            document={document}
            options={options}
            errors={errors}
            readOnly={readOnly}
            session={sim?.session ?? null}
            startedWith={sim?.document ?? null}
            onSession={(session, startedFrom) =>
              setSim(session && startedFrom ? { session, document: startedFrom } : null)
            }
            onClose={() => {
              simClosing.current = true;
              setSimOpen(false);
            }}
            onGoTo={selectAndReveal}
            onShowProblems={() => setDockOpen(true)}
          />
        ) : (
          <PropertiesPanel
            key={selected?.nodeId ?? 'none'}
            document={document}
            node={selected}
            readOnly={readOnly}
            options={options}
            entries={flow.entries}
            problems={{ nodes: document.nodes.length + 1, errors }}
            onCommand={command}
            onSelect={selectAndReveal}
            onAddAfter={(nodeId, portId) => setPalette({ nodeId, portId })}
            onRetryOptions={onRetryOptions}
            onOpenHours={() => guard(onOpenHours)}
            onOpenPrompts={() => guard(onOpenPrompts)}
          />
        )}
      </div>

      {palette ? (
        <Palette
          document={document}
          onClose={() => setPalette(null)}
          onPick={(nodeType, variant) => {
            const anchor = findNode(document, palette.nodeId);
            const portId =
              palette.portId ??
              (anchor ? (openPorts(document, anchor)[0] ?? undefined) : undefined);
            command({
              type: 'ADD_NODE',
              nodeType,
              variant,
              ...(anchor && portId ? { after: { nodeId: anchor.nodeId, portId } } : {}),
            });
            setPalette(null);
          }}
        />
      ) : null}
      {publishing ? (
        <PublishDialog
          api={api}
          flow={flow}
          mode={publishing}
          draftVersion={version}
          dirty={dirty}
          placed={placed}
          errors={errors}
          warnings={warnings}
          save={save}
          onClose={() => setPublishing(null)}
          onFix={(nodeId) => {
            setPublishing(null);
            setDockOpen(true);
            if (nodeId) selectAndReveal(nodeId);
          }}
          onDone={async (published) => {
            setPublishing(null);
            clearRecovery(flowId);
            toastQueue.add(
              {
                title:
                  publishing.kind === 'rollback'
                    ? t('rollback.done', { version: published.version })
                    : t('publish.done', { version: published.version }),
                tone: 'success',
              },
              { timeout: 5000 },
            );
            await onReload(published.id);
          }}
        />
      ) : null}
      {renaming ? (
        <RenameDialog
          api={api}
          flow={flow}
          onClose={() => setRenaming(false)}
          onDone={() => void onReload(version.id)}
        />
      ) : null}
      {duplicating ? (
        <DuplicateFlowDialog
          api={api}
          source={{ name: flow.name, description: flow.description }}
          document={document}
          unsaved={dirty}
          onClose={() => setDuplicating(false)}
          onCreated={(created) => {
            setDuplicating(false);
            guard(() => onOpenFlow(created.id));
          }}
        />
      ) : null}
      {entriesOpen ? (
        <Dialog
          isOpen
          onOpenChange={(open) => (!open ? setEntriesOpen(false) : undefined)}
          title={t('editor.entries.title')}
          footer={(close) => (
            <Button
              onPress={() => {
                close();
                guard(onOpenEntries);
              }}
            >
              {t('editor.entries.manage')}
            </Button>
          )}
        >
          {flow.entries.length === 0 ? (
            <p>{t('editor.entries.none')}</p>
          ) : (
            <ul className="flows-links">
              {flow.entries.map((entry) => (
                <li key={`${entry.kind}:${entry.id}`}>
                  {t(`entryKind.${entry.kind}`)} · {entry.name}
                </li>
              ))}
            </ul>
          )}
        </Dialog>
      ) : null}
      {discarding && draftVersion ? (
        <Dialog
          isOpen
          role="alertdialog"
          onOpenChange={(open) => (!open ? setDiscarding(false) : undefined)}
          title={t('editor.discardDraft')}
          describedBy="flow-discard-body"
          footer={(close) => (
            <>
              <Button onPress={close}>{t('editor.cancel')}</Button>
              <Button
                variant="danger"
                onPress={() => {
                  api.discardDraft(flowId).then(
                    async () => {
                      close();
                      clearRecovery(flowId);
                      toastQueue.add(
                        { title: t('editor.discarded'), tone: 'success' },
                        { timeout: 4000 },
                      );
                      await onReload(liveVersion?.id);
                    },
                    (error) =>
                      toastQueue.add(
                        { title: errorText(t, error), tone: 'critical' },
                        { timeout: 6000 },
                      ),
                  );
                }}
              >
                {t('editor.discardDraft')}
              </Button>
            </>
          )}
        >
          <p id="flow-discard-body">
            {t('editor.discardConfirm', { version: draftVersion.version })}
          </p>
        </Dialog>
      ) : null}
      {pendingLeave ? (
        <Dialog
          isOpen
          onOpenChange={(open) => (!open ? setPendingLeave(null) : undefined)}
          title={t('editor.leaveTitle')}
          describedBy="flow-leave-body"
          footer={(close) => (
            <>
              <Button onPress={close}>{t('editor.stay')}</Button>
              <Button
                variant="danger"
                onPress={() => {
                  clearRecovery(flowId);
                  close();
                  pendingLeave.run();
                }}
              >
                {t('editor.leaveDiscard')}
              </Button>
              <Button
                variant="primary"
                onPress={() => {
                  void save().then((ok) => {
                    if (!ok) return;
                    close();
                    pendingLeave.run();
                  });
                }}
              >
                {t('editor.leaveSave')}
              </Button>
            </>
          )}
        >
          <p id="flow-leave-body">{t('editor.leaveBody', { count: editor.commands.length })}</p>
        </Dialog>
      ) : null}
    </main>
  );
}

function Outline({
  document,
  selectedNodeId,
  readOnly,
  problems,
  reachable,
  onSelect,
  onAdd,
  onRemove,
  onAddAfter,
}: {
  document: FlowDocumentV1;
  selectedNodeId: string | null;
  readOnly: boolean;
  problems: ReadonlyMap<string, number>;
  reachable: ReadonlySet<string>;
  onSelect: (nodeId: string) => void;
  onAdd: () => void;
  onRemove: (nodeId: string) => void;
  onAddAfter: (nodeId: string) => void;
}) {
  const { t, i18n } = useTranslation('flows');
  const [query, setQuery] = useState('');
  const [focusId, setFocusId] = useState<string | null>(null);
  const needle = query.trim().toLocaleLowerCase();
  const order = outlineOrder(document).filter((nodeId) => {
    if (!needle) return true;
    const node = findNode(document, nodeId)!;
    return `${nodeName(t, node)} ${nodeTypeLabel(t, node)}`.toLocaleLowerCase().includes(needle);
  });
  const reached = order.filter((nodeId) => reachable.has(nodeId));
  const unreached = order.filter((nodeId) => !reachable.has(nodeId));
  const visible = [...reached, ...unreached];
  const roving = visible.includes(focusId ?? '')
    ? focusId
    : visible.includes(selectedNodeId ?? '')
      ? selectedNodeId
      : visible[0];
  const domId = (nodeId: string) => `flow-outline-${nodeId}`;
  const move = (nodeId: string, by: number) => {
    const next = visible[visible.indexOf(nodeId) + by];
    if (next) {
      setFocusId(next);
      window.document.getElementById(domId(next))?.focus();
    }
  };
  const row = (nodeId: string) => {
    const node = findNode(document, nodeId)!;
    const count = problems.get(nodeId) ?? 0;
    const isSelected = nodeId === selectedNodeId;
    return (
      <li key={nodeId} className="flow-outline-item">
        <button
          id={domId(nodeId)}
          type="button"
          className="flow-outline-row"
          aria-current={isSelected || undefined}
          tabIndex={nodeId === roving ? 0 : -1}
          onFocus={() => setFocusId(nodeId)}
          onClick={() => onSelect(nodeId)}
          onKeyDown={(event) => {
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault();
              move(nodeId, event.key === 'ArrowDown' ? 1 : -1);
            } else if (
              (event.key === 'Delete' || event.key === 'Backspace') &&
              !readOnly &&
              nodeId !== document.trigger.nodeId
            ) {
              event.preventDefault();
              move(nodeId, -1);
              onRemove(nodeId);
            } else if (
              (event.key === 'a' || event.key === 'A') &&
              !readOnly &&
              !event.metaKey &&
              !event.ctrlKey
            ) {
              event.preventDefault();
              onAddAfter(nodeId);
            }
          }}
        >
          <NodeIcon kind={nodeKind(node)} />
          <span className="flow-outline-name">{nodeName(t, node)}</span>
          {document.settings.fallbackNodeId === nodeId ? (
            <Badge>{t('panel.fallbackTag')}</Badge>
          ) : null}
          {count > 0 ? (
            <span className="flow-outline-problem">
              <span aria-hidden="true">⚠ {count}</span>
              <span className="flows-visually-hidden">{t('panel.problemCount', { count })}</span>
            </span>
          ) : null}
        </button>
        {isSelected && outputPorts(node).length > 0 ? (
          <ul className="flow-outline-exits">
            {outputPorts(node).map((portId) => {
              const target = edgeFrom(document, nodeId, portId)?.target.nodeId;
              return (
                <li
                  key={portId}
                  data-open={(!target && !isOptionalPort(node, portId)) || undefined}
                >
                  {portLabel(t, node, portId, i18n.language)} →{' '}
                  {target
                    ? nodeName(t, findNode(document, target)!)
                    : unconnectedLabel(t, node, portId)}
                </li>
              );
            })}
          </ul>
        ) : null}
      </li>
    );
  };
  return (
    <div className="flow-outline">
      {!readOnly ? (
        <Button size="sm" onPress={onAdd}>
          {t('panel.addNode')}
        </Button>
      ) : null}
      <SearchField
        aria-label={t('panel.searchNodes')}
        placeholder={t('panel.searchNodes')}
        value={query}
        onChange={setQuery}
      />
      <ul className="flow-outline-list" aria-label={t('panel.outlineLabel')}>
        {reached.map(row)}
      </ul>
      {unreached.length > 0 ? (
        <>
          <h3 className="flow-outline-group">
            {t('panel.unreachable', { count: unreached.length })}
          </h3>
          <ul className="flow-outline-list">{unreached.map(row)}</ul>
        </>
      ) : null}
    </div>
  );
}

function variableUsage(document: FlowDocumentV1, key: string): number {
  const patterns = [`{{vars.${key}}}`, `"assign":"${key}"`, `"var":"${key}"`, `["vars","${key}"]`];
  return document.nodes.filter((node) => {
    const json = JSON.stringify(node);
    return patterns.some((pattern) => json.includes(pattern));
  }).length;
}

function Variables({
  document,
  readOnly,
  onCommand,
}: {
  document: FlowDocumentV1;
  readOnly: boolean;
  onCommand: (command: FlowCommand) => void;
}) {
  const { t } = useTranslation('flows');
  const [editing, setEditing] = useState<FlowVariableDeclaration | 'new' | null>(null);
  return (
    <div className="flow-outline">
      {!readOnly ? (
        <Button size="sm" onPress={() => setEditing('new')}>
          {t('variables.add')}
        </Button>
      ) : null}
      {document.variables.length === 0 ? (
        <p className="flows-muted">{t('variables.empty')}</p>
      ) : null}
      <ul className="flow-variables">
        {document.variables.map((variable) => {
          const used = variableUsage(document, variable.key);
          return (
            <li key={variable.key} className="flow-variable">
              <div>
                <code>{variable.key}</code>
                <span className="flows-muted"> · {t(`variables.type_${variable.type}`)}</span>
                {variable.label ? (
                  <span className="flows-description">{variable.label}</span>
                ) : null}
                <span className="flow-variable-flags">
                  {variable.showToAgent ? <Badge>{t('variables.showToAgent')}</Badge> : null}
                  {variable.reportable ? <Badge>{t('variables.reportable')}</Badge> : null}
                  {variable.sensitive ? (
                    <Badge tone="attention">{t('variables.sensitive')}</Badge>
                  ) : null}
                  {contractRole(document, variable.key).input !== 'none' ? (
                    <Badge>
                      {t('variables.contractInputBadge', {
                        need: t(
                          `variables.contractInput_${contractRole(document, variable.key).input}` as never,
                        ),
                      })}
                    </Badge>
                  ) : null}
                  {contractRole(document, variable.key).output ? (
                    <Badge>{t('variables.contractOutput')}</Badge>
                  ) : null}
                </span>
                {used ? (
                  <span className="flows-muted">{t('variables.inUse', { count: used })}</span>
                ) : null}
              </div>
              {!readOnly ? (
                <div className="flow-variable-actions">
                  <Button size="sm" variant="ghost" onPress={() => setEditing(variable)}>
                    {t('variables.edit', { key: variable.key })}
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    isDisabled={used > 0}
                    onPress={() => onCommand({ type: 'REMOVE_VARIABLE', key: variable.key })}
                  >
                    {t('variables.remove')}
                  </Button>
                </div>
              ) : null}
            </li>
          );
        })}
      </ul>
      {editing ? (
        <VariableDialog
          document={document}
          variable={editing === 'new' ? null : editing}
          onClose={() => setEditing(null)}
          onSave={(variable, previousKey, contract) => {
            onCommand({
              type: 'UPSERT_VARIABLE',
              variable,
              ...(previousKey ? { previousKey } : {}),
              ...(contract ? { contract } : {}),
            });
            setEditing(null);
          }}
        />
      ) : null}
    </div>
  );
}

function VariableDialog({
  document,
  variable,
  onClose,
  onSave,
}: {
  document: FlowDocumentV1;
  variable: FlowVariableDeclaration | null;
  onClose: () => void;
  onSave: (
    variable: FlowVariableDeclaration,
    previousKey?: string,
    contract?: ContractRole,
  ) => void;
}) {
  const { t } = useTranslation('flows');
  const subflow = document.kind === 'SUBFLOW';
  const [role, setRole] = useState<ContractRole>(
    variable ? contractRole(document, variable.key) : { input: 'none', output: false },
  );
  const [key, setKey] = useState(variable?.key ?? '');
  const [label, setLabel] = useState(variable?.label ?? '');
  const [type, setType] = useState<FlowVariableType>(variable?.type ?? 'string');
  const [showToAgent, setShowToAgent] = useState(variable?.showToAgent ?? false);
  const [reportable, setReportable] = useState(variable?.reportable ?? false);
  const [sensitive, setSensitive] = useState(variable?.sensitive ?? false);
  const taken =
    key !== variable?.key && document.variables.some((candidate) => candidate.key === key);
  const invalid = !VARIABLE_KEY.test(key);
  const submit = () => {
    if (invalid || taken) return;
    onSave(
      {
        key,
        type,
        ...(label.trim() ? { label: label.trim() } : {}),
        ...(showToAgent && !sensitive ? { showToAgent: true } : {}),
        ...(reportable ? { reportable: true } : {}),
        ...(sensitive ? { sensitive: true } : {}),
      },
      variable?.key,
      subflow ? role : undefined,
    );
  };
  return (
    <Dialog
      isOpen
      onOpenChange={(open) => (!open ? onClose() : undefined)}
      title={variable ? t('variables.edit', { key: variable.key }) : t('variables.add')}
      footer={() => (
        <>
          <Button onPress={onClose}>{t('variables.cancel')}</Button>
          <Button variant="primary" isDisabled={invalid || taken} onPress={submit}>
            {t('variables.save')}
          </Button>
        </>
      )}
    >
      <form
        className="flows-form"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <TextField
          label={t('variables.key')}
          description={t('variables.keyHelp')}
          value={key}
          onChange={setKey}
          maxLength={40}
          autoFocus
          isInvalid={key !== '' && (invalid || taken)}
          errorMessage={taken ? t('variables.keyTaken') : t('variables.keyInvalid')}
        />
        <TextField label={t('variables.label')} value={label} onChange={setLabel} maxLength={80} />
        <Select
          label={t('variables.type')}
          selectedKey={type}
          onSelectionChange={(next) => setType(next as FlowVariableType)}
          options={(['string', 'number', 'boolean'] as const).map((id) => ({
            id,
            label: t(`variables.type_${id}`),
          }))}
        />
        <Checkbox
          isSelected={showToAgent && !sensitive}
          isDisabled={sensitive}
          onChange={setShowToAgent}
        >
          {t('variables.showToAgent')}
        </Checkbox>
        <p className="flows-muted">{t('variables.showToAgentHelp')}</p>
        <Checkbox isSelected={reportable} onChange={setReportable}>
          {t('variables.reportable')}
        </Checkbox>
        <Checkbox isSelected={sensitive} onChange={setSensitive}>
          {t('variables.sensitive')}
        </Checkbox>
        <p className="flows-muted">{t('variables.sensitiveHelp')}</p>
        {subflow ? (
          <>
            <Select
              label={t('variables.contractInputRole')}
              description={t('variables.contractInputHelp')}
              selectedKey={role.input}
              onSelectionChange={(next) =>
                setRole({ ...role, input: next as ContractRole['input'] })
              }
              options={(['none', 'optional', 'required'] as const).map((id) => ({
                id,
                label: t(`variables.contractInput_${id}`),
              }))}
            />
            <Checkbox isSelected={role.output} onChange={(output) => setRole({ ...role, output })}>
              {t('variables.contractOutputRole')}
            </Checkbox>
            <p className="flows-muted">{t('variables.contractOutputHelp')}</p>
          </>
        ) : null}
      </form>
    </Dialog>
  );
}

interface PaletteItem {
  type: FlowStepNodeType;
  variant?: string;
  kind: string;
}

const CONDITIONS: PaletteItem[] = [
  { type: 'CONDITION', variant: 'EXPRESSION', kind: 'CONDITION_EXPRESSION' },
  { type: 'CONDITION', variant: 'QUEUE_STATUS', kind: 'CONDITION_QUEUE_STATUS' },
  { type: 'SETVAR', kind: 'SETVAR' },
];

const PALETTE_KINDS: Record<
  FlowDocumentV1['family'],
  Record<'basic' | 'advanced', PaletteItem[]>
> = {
  CHAT: {
    basic: [
      { type: 'PLAY', kind: 'PLAY' },
      { type: 'COLLECT', kind: 'COLLECT_QUICK_REPLY' },
      { type: 'COLLECT', variant: 'TEXT', kind: 'COLLECT_TEXT' },
      { type: 'CONDITION', kind: 'CONDITION_BUSINESS_HOURS' },
      { type: 'QUEUE', kind: 'QUEUE' },
      { type: 'END', kind: 'END' },
    ],
    // #1331 a bot or an outside system takes part in the chat
    advanced: [
      ...CONDITIONS,
      { type: 'IDENTIFY', kind: 'IDENTIFY' },
      { type: 'LOOKUP', kind: 'LOOKUP' },
      { type: 'BOT', kind: 'BOT' },
      { type: 'API', kind: 'API' },
      { type: 'SUBFLOW', kind: 'SUBFLOW' },
      { type: 'SURVEY', kind: 'SURVEY' },
    ],
  },
  VOICE: {
    basic: [
      { type: 'PLAY', kind: 'PLAY_AUDIO' },
      { type: 'COLLECT', variant: 'MENU', kind: 'COLLECT_MENU' },
      { type: 'COLLECT', variant: 'DIGITS', kind: 'COLLECT_DIGITS' },
      { type: 'CONDITION', kind: 'CONDITION_BUSINESS_HOURS' },
      { type: 'QUEUE', kind: 'QUEUE' },
      { type: 'END', kind: 'END' },
    ],
    // #1365 a voice bot takes the call; an API step is chat only for now
    // #1372 6c the caller asks to be called back, or leaves a message for it; 6d goes to an outside number
    advanced: [
      ...CONDITIONS,
      { type: 'IDENTIFY', kind: 'IDENTIFY' },
      { type: 'LOOKUP', kind: 'LOOKUP' },
      { type: 'CALLBACK', kind: 'CALLBACK' },
      { type: 'VOICEMAIL', kind: 'VOICEMAIL' },
      { type: 'TRANSFER', kind: 'TRANSFER' },
      { type: 'BOT', kind: 'BOT' },
      { type: 'SUBFLOW', kind: 'SUBFLOW' },
      { type: 'SURVEY', kind: 'SURVEY' },
    ],
  },
};

/** what a step does on a call, where the words for a chat would be wrong */
const VOICE_HELP: Readonly<Record<string, string>> = {
  QUEUE: 'QUEUE_VOICE',
  END: 'END_VOICE',
  BOT: 'BOT_VOICE',
  IDENTIFY: 'IDENTIFY_VOICE',
};

const PALETTE_PORTS: Record<string, string[]> = {
  PLAY: ['next'],
  PLAY_AUDIO: ['next'],
  COLLECT_QUICK_REPLY: ['noMatch', 'timeout'],
  COLLECT_TEXT: ['done', 'noMatch', 'timeout'],
  COLLECT_MENU: ['noMatch', 'timeout'],
  COLLECT_DIGITS: ['done', 'noMatch', 'timeout'],
  CONDITION_BUSINESS_HOURS: ['open', 'closed'],
  CONDITION_EXPRESSION: ['else'],
  CONDITION_QUEUE_STATUS: ['yes', 'no'],
  SETVAR: ['next'],
  BOT: ['resolved', 'handoff', 'failed', 'timeout'],
  API: ['success', 'failed'],
  IDENTIFY: ['found', 'notFound'],
  LOOKUP: ['found', 'notFound'],
  CALLBACK: ['scheduled', 'failed'],
  VOICEMAIL: ['recorded', 'failed'],
  TRANSFER: ['failed'],
  SUBFLOW: ['done'],
  SURVEY: ['answered', 'noAnswer', 'skipped'],
  QUEUE: ['failed'],
  END: [],
};

function Palette({
  document,
  onClose,
  onPick,
}: {
  document: FlowDocumentV1;
  onClose: () => void;
  onPick: (type: FlowStepNodeType, variant?: string) => void;
}) {
  const { t } = useTranslation('flows');
  const allowed = paletteFor(document.family);
  const full = document.nodes.length >= 200;
  const [query, setQuery] = useState('');
  const needle = query.trim().toLocaleLowerCase();
  return (
    <Dialog
      isOpen
      onOpenChange={(open) => (!open ? onClose() : undefined)}
      title={t('palette.title')}
    >
      {full ? <p className="flows-row-error">{t('palette.full', { count: 200 })}</p> : null}
      <SearchField
        aria-label={t('palette.search')}
        placeholder={t('palette.search')}
        value={query}
        onChange={setQuery}
        autoFocus
      />
      {(['basic', 'advanced'] as const).map((group) => {
        const items = PALETTE_KINDS[document.family][group].filter(
          (item) =>
            (allowed.basic.includes(item.type) || allowed.advanced.includes(item.type)) &&
            (!needle ||
              String(t(`node.${item.kind}` as never))
                .toLocaleLowerCase()
                .includes(needle)),
        );
        if (items.length === 0) return null;
        return (
          <section
            key={group}
            className="flow-palette-group"
            aria-labelledby={`flow-palette-${group}`}
          >
            <h3 id={`flow-palette-${group}`}>{t(`palette.${group}`)}</h3>
            <ul className="flow-palette">
              {items.map((item) => (
                <li key={item.kind}>
                  <button
                    type="button"
                    className="flow-palette-item"
                    disabled={full}
                    onClick={() => onPick(item.type, item.variant)}
                  >
                    <span className="flow-palette-name">
                      <NodeIcon kind={item.kind} />
                      {t(`node.${item.kind}` as never)}
                    </span>
                    <span className="flows-muted">
                      {t(
                        `nodeHelp.${(document.family === 'VOICE' && VOICE_HELP[item.kind]) || item.kind}` as never,
                      )}
                    </span>
                    {PALETTE_PORTS[item.kind]!.length ? (
                      <span className="flows-muted">
                        {t('palette.exits', {
                          ports: [
                            ...(item.kind === 'COLLECT_MENU' ? [t('palette.perKey')] : []),
                            ...PALETTE_PORTS[item.kind]!.map((port) =>
                              t(
                                (item.kind === 'COLLECT_DIGITS' && port === 'noMatch'
                                  ? 'port.digitsInvalid'
                                  : item.kind === 'BOT' || item.kind === 'API'
                                    ? `port.${item.kind === 'BOT' ? 'bot' : 'api'}.${port}`
                                    : item.kind === 'CALLBACK' ||
                                        item.kind === 'VOICEMAIL' ||
                                        item.kind === 'TRANSFER' ||
                                        item.kind === 'SUBFLOW' ||
                                        item.kind === 'SURVEY'
                                      ? `port.${item.kind.toLowerCase()}.${port}`
                                      : `port.${port}`) as never,
                              ),
                            ),
                          ].join(', '),
                        })}
                      </span>
                    ) : null}
                  </button>
                </li>
              ))}
            </ul>
          </section>
        );
      })}
    </Dialog>
  );
}

function Problems({
  open,
  onToggle,
  placed,
  errors,
  warnings,
  document,
  onGoTo,
}: {
  open: boolean;
  onToggle: () => void;
  placed: PlacedDiagnostic[];
  errors: number;
  warnings: number;
  document: FlowDocumentV1;
  onGoTo: (nodeId: string) => void;
}) {
  const { t } = useTranslation('flows');
  return (
    <section
      className={`flow-dock${open ? ' flow-dock-open' : ''}`}
      aria-labelledby="flow-dock-title"
    >
      <button type="button" className="flow-dock-head" aria-expanded={open} onClick={onToggle}>
        <span id="flow-dock-title">{t('problems.title')}</span>
        <span className={errors ? 'flows-error-text' : 'flows-muted'}>
          {errors || warnings ? problemSummary(t, errors, warnings) : t('problems.none')}
        </span>
        <span aria-hidden="true">{open ? '▾' : '▴'}</span>
      </button>
      {open ? (
        placed.length === 0 ? (
          <p className="flows-muted flow-dock-body">{t('problems.none')}</p>
        ) : (
          <ul className="flow-dock-body flow-problems">
            {placed.map((item, index) => {
              const node = item.nodeIds[0] ? findNode(document, item.nodeIds[0]) : undefined;
              const label = (
                <>
                  <Badge tone={item.diagnostic.severity === 'error' ? 'critical' : 'attention'}>
                    {t(
                      item.diagnostic.severity === 'error' ? 'problems.error' : 'problems.warning',
                    )}
                  </Badge>
                  <span className="flow-problem-node">
                    {node ? nodeName(t, node) : t('problems.flow')}
                  </span>
                  <span>{item.text}</span>
                </>
              );
              return (
                <li key={index}>
                  {node ? (
                    <button
                      type="button"
                      className="flow-problem"
                      onClick={() => onGoTo(node.nodeId)}
                    >
                      {label}
                    </button>
                  ) : (
                    <div className="flow-problem">{label}</div>
                  )}
                  <details className="flow-problem-tech">
                    <summary>{t('problems.technical')}</summary>
                    <code>
                      {item.diagnostic.code} {item.diagnostic.message}
                    </code>
                  </details>
                </li>
              );
            })}
          </ul>
        )
      ) : null}
    </section>
  );
}

function PublishDialog({
  api,
  flow,
  mode,
  draftVersion,
  dirty,
  placed,
  errors,
  warnings,
  save,
  onClose,
  onFix,
  onDone,
}: {
  api: FlowApi;
  flow: FlowSummary;
  mode: { kind: 'publish' } | { kind: 'rollback'; version: FlowVersionSummary };
  draftVersion: FlowVersionSummary;
  dirty: boolean;
  placed: PlacedDiagnostic[];
  errors: number;
  warnings: number;
  save: () => Promise<boolean>;
  onClose: () => void;
  onFix: (nodeId?: string) => void;
  onDone: (published: FlowVersionSummary) => void;
}) {
  const { t } = useTranslation('flows');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const rollback = mode.kind === 'rollback';
  const target = rollback ? mode.version : draftVersion;
  const blocked = !rollback && errors > 0;
  const entries = flow.entries.map((entry) => entry.name).join(', ');
  const submit = async () => {
    if (rollback && !note.trim()) return;
    setBusy(true);
    setFailure(null);
    if (!rollback && dirty && !(await save())) {
      setBusy(false);
      setFailure(t('editor.saveFailed'));
      return;
    }
    try {
      const published = await api.publish(flow.id, {
        ...(note.trim() ? { note: note.trim() } : {}),
        ...(rollback ? { versionId: mode.version.id } : {}),
      });
      onDone(published);
    } catch (error) {
      setBusy(false);
      // #1372 6e a subflow version refused for a flow that calls it: name the flow, not the subflow's own steps
      const broken =
        error instanceof FlowApiError
          ? error.diagnostics.filter((item) => item.path?.startsWith('callers.'))
          : [];
      setFailure(
        broken.length
          ? t('publish.subflowBreaks', {
              flows: broken
                .map(
                  (item) =>
                    flow.callers?.find((caller) => `callers.${caller.id}` === item.path)?.name ??
                    t('sim.subflowUnnamed'),
                )
                .join(', '),
            })
          : errorText(t, error),
      );
    }
  };
  const errorItems = placed.filter((item) => item.diagnostic.severity === 'error');
  return (
    <Dialog
      isOpen
      isDismissable={!busy}
      onOpenChange={(open) => (!open && !busy ? onClose() : undefined)}
      title={
        rollback
          ? t('rollback.title', { version: target.version, name: flow.name })
          : t('publish.title', { version: target.version, name: flow.name })
      }
      footer={() => (
        <>
          <Button onPress={onClose} isDisabled={busy}>
            {t('publish.cancel')}
          </Button>
          {blocked ? (
            <Button variant="primary" onPress={() => onFix(errorItems[0]?.nodeIds[0])}>
              {t('publish.fix')}
            </Button>
          ) : (
            <Button
              variant="primary"
              isDisabled={busy || (rollback && !note.trim())}
              onPress={() => void submit()}
            >
              {busy
                ? t('publish.publishing')
                : rollback
                  ? t('rollback.submit', { version: target.version })
                  : dirty
                    ? t('publish.saveAndPublish')
                    : t('publish.submit')}
            </Button>
          )}
        </>
      )}
    >
      <div className="flows-form">
        {flow.kind === 'SUBFLOW' ? (
          // #1372 6e publishing a subflow changes every flow that calls it, for new work
          <p>
            {flow.callers?.length
              ? t('publish.subflowImpact', {
                  flows: flow.callers.map((caller) => caller.name).join(', '),
                })
              : t('publish.subflowUnused')}
          </p>
        ) : (
          <p>{entries ? t('publish.impact', { entries }) : t('publish.noEntries')}</p>
        )}
        {!rollback ? (
          blocked ? (
            <div role="alert">
              <p className="flows-error-text">{t('publish.blocked', { count: errors })}</p>
              <ul className="flow-problems">
                {errorItems.slice(0, 5).map((item, index) => (
                  <li key={index}>{item.text}</li>
                ))}
              </ul>
              {errorItems.length > 5 ? (
                <p className="flows-muted">{t('publish.more', { count: errorItems.length - 5 })}</p>
              ) : null}
            </div>
          ) : (
            <p>
              <Badge tone="success">{t('publish.clean')}</Badge>
              {warnings ? (
                <span className="flows-muted"> {t('publish.warnings', { count: warnings })}</span>
              ) : null}
            </p>
          )
        ) : null}
        {!blocked ? (
          <TextField
            label={t('publish.note')}
            value={note}
            onChange={setNote}
            multiline
            maxLength={500}
            autoFocus
            isRequired={rollback}
            description={rollback ? t('publish.noteRequired') : undefined}
          />
        ) : null}
        {failure ? (
          <p className="flows-error-text" role="alert">
            {failure}
          </p>
        ) : null}
      </div>
    </Dialog>
  );
}

function RenameDialog({
  api,
  flow,
  onClose,
  onDone,
}: {
  api: FlowApi;
  flow: FlowSummary;
  onClose: () => void;
  onDone: () => void;
}) {
  const { t } = useTranslation('flows');
  const [name, setName] = useState(flow.name);
  const [description, setDescription] = useState(flow.description);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<{ code?: string; text: string } | null>(null);
  const submit = () => {
    if (!name.trim()) return;
    setBusy(true);
    api
      .update(flow.id, {
        name: name.trim(),
        description: description.trim(),
        expectedRevision: flow.revision,
      })
      .then(
        () => {
          onClose();
          onDone();
        },
        (error: { code?: string }) => {
          setBusy(false);
          setFailure({ code: error.code, text: errorText(t, error) });
        },
      );
  };
  return (
    <Dialog
      isOpen
      onOpenChange={(open) => (!open && !busy ? onClose() : undefined)}
      title={t('editor.renameTitle')}
      footer={() => (
        <>
          <Button onPress={onClose} isDisabled={busy}>
            {t('editor.cancel')}
          </Button>
          <Button variant="primary" onPress={submit} isDisabled={busy || !name.trim()}>
            {t('editor.apply')}
          </Button>
        </>
      )}
    >
      <form
        className="flows-form"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <TextField
          label={t('editor.name')}
          value={name}
          onChange={setName}
          maxLength={80}
          autoFocus
          isInvalid={failure?.code === 'NAME_TAKEN'}
          errorMessage={failure?.code === 'NAME_TAKEN' ? failure.text : undefined}
        />
        <TextField
          label={t('editor.description')}
          value={description}
          onChange={setDescription}
          multiline
          maxLength={500}
        />
        {failure && failure.code !== 'NAME_TAKEN' ? (
          <p className="flows-error-text" role="alert">
            {failure.text}
          </p>
        ) : null}
      </form>
    </Dialog>
  );
}
