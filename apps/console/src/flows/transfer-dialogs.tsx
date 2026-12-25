/**
 * #1201 round 2: dialogs that make a new flow from a document — import from a file, duplicate.
 *
 * Both create a flow whose first draft is the document and open it; nothing is published and no
 * entry point is bound. Import lets the Admin map queues, schedules and prompt files the file names but
 * this tenant does not have; a reference left unmapped shows in the draft's problems.
 */
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from '@d-contact/i18n/react';
import type { FlowDocumentV1, FlowFamily } from '@d-contact/flow-engine';
import { Button, Dialog, FileTrigger, Select, TextField, toastQueue } from '@d-contact/ui-react';
import type { FlowApi, FlowOptions, FlowSummary } from './api.js';
import { errorText } from './labels.js';
import type { VoicePrompt } from './prompts-api.js';
import {
  FLOW_IMPORT_MAX_BYTES,
  flowReferences,
  freeName,
  parseImport,
  poolOf,
  remapReferences,
  suggestMapping,
  type FlowExportFile,
  type FlowReference,
  type ImportProblem,
  type ReferencePools,
} from './transfer.js';

/** what a flow of this family can point at in this tenant */
function poolsFor(loaded: Loaded, family: FlowFamily): ReferencePools {
  return {
    queues: loaded.options.queues.filter((queue) => family === 'CHAT' || queue.voice),
    businessHours: loaded.options.businessHours,
    prompts: loaded.prompts,
  };
}

const UNMAPPED = '__unmapped__';

type Loaded = { options: FlowOptions; prompts: VoicePrompt[]; names: string[] };

/** Options for the mapping and the names already taken; one request each when the dialog opens. */
function useTenantLists(api: FlowApi) {
  const [state, setState] = useState<
    { status: 'loading' } | { status: 'error' } | ({ status: 'ready' } & Loaded)
  >({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    setState({ status: 'loading' });
    Promise.all([api.options(), api.prompts.list(), api.list()]).then(
      ([options, { prompts }, list]) =>
        live &&
        setState({
          status: 'ready',
          options,
          prompts,
          names: list.flows.map((flow) => flow.name),
        }),
      () => live && setState({ status: 'error' }),
    );
    return () => {
      live = false;
    };
  }, [api, attempt]);
  return { state, retry: () => setAttempt((n) => n + 1) };
}

function useCreate(api: FlowApi, onCreated: (flow: FlowSummary) => void) {
  const { t } = useTranslation('flows');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ field?: string; text: string } | null>(null);
  const create = (input: { name: string; description: string; document: FlowDocumentV1 }) => {
    if (!input.name.trim()) {
      setError({ field: 'name', text: t('transfer.nameRequired') });
      return;
    }
    setBusy(true);
    setError(null);
    api
      .create({
        name: input.name.trim(),
        description: input.description,
        family: input.document.family,
        // #1372 6e a subflow file comes back as a subflow
        ...(input.document.kind === 'SUBFLOW' ? { kind: 'SUBFLOW' as const } : {}),
        document: input.document,
      })
      .then(
        (flow) => {
          toastQueue.add(
            { title: t('create.done', { name: flow.name }), tone: 'success' },
            { timeout: 4000 },
          );
          onCreated(flow);
        },
        (failure: { code?: string; field?: string }) => {
          setBusy(false);
          setError({
            field: failure.code === 'NAME_TAKEN' ? 'name' : failure.field,
            text: errorText(t, failure),
          });
        },
      );
  };
  // typing again clears a name error so Enter submits the form again
  const nameChanged = () => setError((current) => (current?.field === 'name' ? null : current));
  return { busy, error, create, nameChanged };
}

export function ImportFlowDialog({
  api,
  onClose,
  onCreated,
}: {
  api: FlowApi;
  onClose: () => void;
  onCreated: (flow: FlowSummary) => void;
}) {
  const { t } = useTranslation('flows');
  const lists = useTenantLists(api);
  const [picked, setPicked] = useState<{ fileName: string; file: FlowExportFile } | null>(null);
  const [problem, setProblem] = useState<ImportProblem | null>(null);
  const [name, setName] = useState('');
  const [mapping, setMapping] = useState<Map<string, string | null>>(new Map());
  const { busy, error, create, nameChanged } = useCreate(api, onCreated);
  const [failedFile, setFailedFile] = useState<string | null>(null);

  const references = useMemo<FlowReference[]>(
    () => (picked ? flowReferences(picked.file.document, picked.file.references) : []),
    [picked],
  );
  const ready = lists.state.status === 'ready' ? lists.state : null;
  const pools = ready && picked ? poolsFor(ready, picked.file.document.family) : null;
  const missing = pools
    ? references.filter(
        (ref) => !poolOf(pools, ref.kind).some((option) => option.id.toLowerCase() === ref.id),
      )
    : [];
  const unmapped = missing.filter((ref) => !mapping.get(`${ref.kind}:${ref.id}`)).length;

  const choose = async (file: File) => {
    const result = parseImport(
      file.size > FLOW_IMPORT_MAX_BYTES ? '' : await file.text(),
      file.size,
    );
    if (!result.ok) {
      setProblem(result.problem);
      setFailedFile(file.name);
      setPicked(null);
      return;
    }
    setProblem(null);
    setFailedFile(null);
    setPicked({ fileName: file.name, file: result.file });
    if (ready) {
      setName(
        freeName(result.file.flow.name || file.name.replace(/\.json$/i, ''), ready.names, {
          fallback: t('transfer.fallbackName'),
        }),
      );
      setMapping(
        suggestMapping(
          flowReferences(result.file.document, result.file.references),
          poolsFor(ready, result.file.document.family),
        ),
      );
    }
  };

  const submit = () => {
    if (!picked) return;
    const chosen = new Map<string, string>();
    for (const [key, value] of mapping) if (value) chosen.set(key, value);
    create({
      name,
      description: picked.file.flow.description,
      document: remapReferences(picked.file.document, chosen),
    });
  };

  const label = (ref: FlowReference) =>
    t(`transfer.map.${ref.kind}`, {
      name: ref.name ?? ref.id.slice(0, 8),
      count: ref.nodeIds.length,
    });

  return (
    <Dialog
      isOpen
      onOpenChange={(open) => (!open && !busy ? onClose() : undefined)}
      title={t('transfer.importTitle')}
      footer={() => (
        <>
          <Button onPress={onClose} isDisabled={busy}>
            {t('create.cancel')}
          </Button>
          <Button variant="primary" onPress={submit} isDisabled={busy || !picked || !ready}>
            {t('transfer.importSubmit')}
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
        <p className="flows-muted">{t('transfer.importIntro')}</p>
        {lists.state.status === 'error' ? (
          <div className="flows-banner flows-banner-critical" role="alert">
            <span>{t('transfer.listsFailed')}</span>
            <Button size="sm" onPress={lists.retry}>
              {t('error.retry')}
            </Button>
          </div>
        ) : null}
        <div className="flow-import-file">
          <FileTrigger
            acceptedFileTypes={['application/json', '.json']}
            onSelect={(files) => {
              const file = files?.[0];
              if (file) void choose(file);
            }}
          >
            <Button isDisabled={busy || !ready}>
              {picked ? t('transfer.chooseAgain') : t('transfer.choose')}
            </Button>
          </FileTrigger>
          <span className="flows-muted" aria-live="polite">
            {picked ? picked.fileName : (failedFile ?? t('transfer.noFile'))}
          </span>
        </div>
        {problem ? (
          <p className="flows-error" role="alert">
            {t(`transfer.problem.${problem}`)}
          </p>
        ) : null}
        {picked && ready ? (
          <>
            <TextField
              autoFocus
              label={t('create.name')}
              value={name}
              onChange={(value) => {
                setName(value);
                nameChanged();
              }}
              validationBehavior="aria"
              maxLength={80}
              isRequired
              isInvalid={error?.field === 'name'}
              errorMessage={error?.field === 'name' ? error.text : undefined}
            />
            <p className="flows-muted">
              {t('transfer.fileSummary', {
                count: picked.file.document.nodes.length + 1,
                version: picked.file.flow.version,
              })}
            </p>
            {missing.length ? (
              <fieldset className="flow-import-map">
                <legend>{t('transfer.mapTitle')}</legend>
                <p className="flows-muted">
                  {t(
                    missing.some((ref) => ref.kind === 'prompt')
                      ? 'transfer.mapHintPrompts'
                      : 'transfer.mapHint',
                  )}
                </p>
                {missing.map((ref) => {
                  const key = `${ref.kind}:${ref.id}`;
                  const pool = pools ? poolOf(pools, ref.kind) : [];
                  return (
                    <Select
                      key={key}
                      label={label(ref)}
                      selectedKey={mapping.get(key) ?? UNMAPPED}
                      onSelectionChange={(value) =>
                        setMapping((current) =>
                          new Map(current).set(key, value === UNMAPPED ? null : String(value)),
                        )
                      }
                      options={[
                        { id: UNMAPPED, label: t('transfer.unmapped') },
                        ...pool.map((option) => ({
                          id: option.id,
                          label: option.language
                            ? `${option.name} · ${t(`prompts.languages.${option.language}`)}`
                            : option.name,
                        })),
                      ]}
                    />
                  );
                })}
                {unmapped ? (
                  <p className="flows-muted" role="note">
                    {t('transfer.unmappedLeft', { count: unmapped })}
                  </p>
                ) : null}
              </fieldset>
            ) : references.length ? (
              <p className="flows-muted">{t('transfer.allFound', { count: references.length })}</p>
            ) : null}
          </>
        ) : null}
        {error && error.field !== 'name' ? (
          <p className="flows-error" role="alert">
            {error.text}
          </p>
        ) : null}
      </form>
    </Dialog>
  );
}

export function DuplicateFlowDialog({
  api,
  source,
  document,
  unsaved = false,
  onClose,
  onCreated,
}: {
  api: FlowApi;
  source: { name: string; description: string };
  document: FlowDocumentV1;
  /** the editor has changes not saved yet: the copy takes them, this flow keeps its saved draft */
  unsaved?: boolean;
  onClose: () => void;
  onCreated: (flow: FlowSummary) => void;
}) {
  const { t } = useTranslation('flows');
  const lists = useTenantLists(api);
  const [name, setName] = useState<string | null>(null);
  const { busy, error, create, nameChanged } = useCreate(api, onCreated);
  const ready = lists.state.status === 'ready' ? lists.state : null;
  // the field is usable at once; the suggestion becomes unique when the list of names arrives
  const shown =
    name ??
    freeName(source.name, ready?.names ?? [], {
      suffix: t('transfer.copySuffix'),
      fallback: t('transfer.fallbackName'),
    });
  const submit = () =>
    create({ name: shown, description: source.description, document: structuredClone(document) });
  return (
    <Dialog
      isOpen
      onOpenChange={(open) => (!open && !busy ? onClose() : undefined)}
      title={t('transfer.duplicateTitle')}
      footer={() => (
        <>
          <Button onPress={onClose} isDisabled={busy}>
            {t('create.cancel')}
          </Button>
          <Button variant="primary" onPress={submit} isDisabled={busy || !ready}>
            {t('transfer.duplicateSubmit')}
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
        <p className="flows-muted">{t('transfer.duplicateIntro')}</p>
        {unsaved ? <p className="flows-muted">{t('transfer.duplicateUnsaved')}</p> : null}
        {lists.state.status === 'error' ? (
          <div className="flows-banner flows-banner-critical" role="alert">
            <span>{t('transfer.listsFailed')}</span>
            <Button size="sm" onPress={lists.retry}>
              {t('error.retry')}
            </Button>
          </div>
        ) : null}
        <TextField
          label={t('create.name')}
          value={shown}
          onChange={(value) => {
            setName(value);
            nameChanged();
          }}
          maxLength={80}
          isRequired
          autoFocus
          validationBehavior="aria"
          isInvalid={error?.field === 'name'}
          errorMessage={error?.field === 'name' ? error.text : undefined}
        />
        {error && error.field !== 'name' ? (
          <p className="flows-error" role="alert">
            {error.text}
          </p>
        ) : null}
      </form>
    </Dialog>
  );
}
