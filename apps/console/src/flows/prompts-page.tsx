/**
 * #1248: the library of voice prompt files. An Admin adds, renames and deletes; a Supervisor listens.
 * The audio of a file never changes: a correction is a new file chosen in the flow.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from '@d-contact/i18n/react';
import type { FlowLanguage } from '@d-contact/flow-engine';
import {
  Badge,
  Button,
  Cell,
  Column,
  Dialog,
  FileTrigger,
  Row,
  SearchField,
  Select,
  Table,
  TableBody,
  TableHeader,
  TextField,
  toastQueue,
} from '@d-contact/ui-react';
import { errorText, formatTime, type FlowT } from './labels.js';
import {
  convertPrompt,
  promptDuration,
  promptNameOf,
  type ConvertedPrompt,
  type PromptProblem,
} from './prompt-audio.js';
import type { VoicePrompt, VoicePromptApi, VoicePromptList } from './prompts-api.js';

type Converted = Extract<ConvertedPrompt, { ok: true }>;
type LanguageFilter = 'all' | FlowLanguage;

const PROMPT_ERRORS = [
  'NAME_TAKEN',
  'IN_USE',
  'LIMIT_REACHED',
  'AUDIO_INVALID',
  'AUDIO_TOO_LONG',
  'STORAGE_UNAVAILABLE',
];

function promptError(t: FlowT, error: unknown): string {
  const code = (error as { code?: string } | undefined)?.code;
  return code && PROMPT_ERRORS.includes(code)
    ? t(`prompts.error.${code}` as never)
    : errorText(t, error);
}

/** Moves to the field an error is about, so keyboard and screen reader users meet it. */
function useFocusInvalid(error: unknown) {
  const form = useRef<HTMLFormElement>(null);
  useEffect(() => {
    if (error) form.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  }, [error]);
  return form;
}

/** One sound at a time; leaving the page stops it. */
function usePlayer(onFailed: (error: unknown) => void) {
  const [active, setActive] = useState<{ id: string; loading: boolean } | null>(null);
  const current = useRef<{ stop(): void } | null>(null);
  const failed = useRef(onFailed);
  failed.current = onFailed;

  const stop = useCallback(() => {
    current.current?.stop();
    current.current = null;
    setActive(null);
  }, []);
  useEffect(() => () => current.current?.stop(), []);

  const play = useCallback(
    async (id: string, load: () => Promise<Blob>) => {
      stop();
      let url: string | undefined;
      const audio = new Audio();
      const session = {
        stop() {
          audio.pause();
          if (url) URL.revokeObjectURL(url);
        },
      };
      current.current = session;
      setActive({ id, loading: true });
      try {
        const blob = await load();
        if (current.current !== session) return;
        url = URL.createObjectURL(blob);
        audio.src = url;
        audio.onended = () => {
          if (current.current === session) stop();
        };
        await audio.play();
        if (current.current === session) setActive({ id, loading: false });
      } catch (error) {
        if (current.current !== session) return;
        stop();
        failed.current(error);
      }
    },
    [stop],
  );
  return { active, play, stop };
}

type State =
  | { status: 'loading' }
  | { status: 'error'; forbidden: boolean }
  | { status: 'ready'; data: VoicePromptList };

export function PromptsPage({
  api,
  flowHref,
  onOpenFlow,
}: {
  api: VoicePromptApi;
  flowHref: (flowId: string) => string;
  onOpenFlow: (flowId: string) => void;
}) {
  const { t, i18n } = useTranslation('flows');
  const [state, setState] = useState<State>({ status: 'loading' });
  const [query, setQuery] = useState('');
  const [language, setLanguage] = useState<LanguageFilter>('all');
  const [dialog, setDialog] = useState<
    { kind: 'upload' } | { kind: 'rename' | 'delete'; prompt: VoicePrompt } | null
  >(null);
  const filters = useRef<HTMLDivElement>(null);
  const player = usePlayer((error) =>
    toastQueue.add({ title: promptError(t, error), tone: 'critical' }, { timeout: 8000 }),
  );

  const load = useCallback(
    () =>
      api.list().then(
        (data) => setState({ status: 'ready', data }),
        (error: { status?: number }) =>
          setState({ status: 'error', forbidden: error.status === 403 }),
      ),
    [api],
  );
  useEffect(() => {
    void load();
  }, [load]);
  const retry = () => {
    setState({ status: 'loading' });
    void load();
  };

  const ready = state.status === 'ready' ? state.data : undefined;
  const visible = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    return (ready?.prompts ?? []).filter(
      (prompt) =>
        (!needle || prompt.name.toLocaleLowerCase().includes(needle)) &&
        (language === 'all' || prompt.language === language),
    );
  }, [ready, query, language]);

  if (state.status === 'error' && state.forbidden)
    return (
      <section className="flows-notice" role="note">
        <h1 id="flows-page-title" tabIndex={-1}>
          {t('prompts.forbiddenTitle')}
        </h1>
        <p>{t('prompts.forbidden')}</p>
      </section>
    );

  const full = !!ready && ready.prompts.length >= ready.limits.files;
  const openUpload = () => {
    player.stop();
    setDialog({ kind: 'upload' });
  };
  const clearFilters = () => {
    setQuery('');
    setLanguage('all');
    // the button that was pressed goes away with the empty result
    filters.current?.querySelector('input')?.focus();
  };
  const done = (title: string) => {
    toastQueue.add({ title, tone: 'success' }, { timeout: 4000 });
    setDialog(null);
    void load();
  };

  return (
    <section className="flows-list" aria-busy={state.status === 'loading'}>
      <header className="flows-head">
        <div>
          <h1 id="flows-page-title" tabIndex={-1}>
            {t('prompts.title')}
          </h1>
          <p>{t('prompts.subtitle')}</p>
        </div>
        {ready?.canEdit ? (
          <div className="flows-head-actions">
            <Button variant="primary" isDisabled={full} onPress={openUpload}>
              {t('prompts.add')}
            </Button>
          </div>
        ) : null}
      </header>
      {ready && !ready.canEdit ? (
        <p className="flows-banner" role="note">
          {t('prompts.readOnly')}
        </p>
      ) : null}
      {ready?.canEdit && full ? (
        <p className="flows-banner" role="note">
          {t('prompts.full', { count: ready.limits.files })}
        </p>
      ) : null}
      {state.status === 'error' ? (
        <div className="flows-banner flows-banner-critical" role="alert">
          <span>{t('prompts.loadFailed')}</span>
          <Button size="sm" onPress={retry}>
            {t('error.retry')}
          </Button>
        </div>
      ) : null}
      {state.status === 'loading' || ready?.prompts.length ? (
        <div className="flows-filters" ref={filters}>
          <SearchField
            aria-label={t('prompts.search')}
            placeholder={t('prompts.search')}
            value={query}
            onChange={setQuery}
          />
          <Select
            aria-label={t('prompts.language')}
            selectedKey={language}
            onSelectionChange={(key) => setLanguage(key as LanguageFilter)}
            options={(['all', 'th', 'en'] as const).map((id) => ({
              id,
              label: t(`prompts.languages.${id}`),
            }))}
          />
          <span className="flows-count" role="status">
            {ready ? t('prompts.count', { count: visible.length }) : null}
          </span>
        </div>
      ) : null}
      {state.status === 'loading' ? (
        <div className="flows-skeleton" aria-label={t('prompts.loading')}>
          {Array.from({ length: 6 }, (_, index) => (
            <span key={index} />
          ))}
        </div>
      ) : null}
      {ready && ready.prompts.length === 0 ? (
        <div className="flows-empty">
          <h2>{t('prompts.empty.title')}</h2>
          <p>{t(ready.canEdit ? 'prompts.empty.body' : 'prompts.empty.readOnly')}</p>
          {ready.canEdit ? (
            <Button variant="primary" onPress={openUpload}>
              {t('prompts.add')}
            </Button>
          ) : null}
        </div>
      ) : null}
      {ready && ready.prompts.length > 0 ? (
        <Table aria-label={t('prompts.title')} className="flows-table flows-prompts">
          <TableHeader>
            <Column isRowHeader>{t('prompts.col.name')}</Column>
            <Column>{t('prompts.col.language')}</Column>
            <Column>{t('prompts.col.duration')}</Column>
            <Column>{t('prompts.col.usedBy')}</Column>
            <Column>{t('prompts.col.updated')}</Column>
            <Column>{t('prompts.col.actions')}</Column>
          </TableHeader>
          <TableBody
            renderEmptyState={() => (
              <div className="flows-empty">
                <p>{t('prompts.empty.filtered')}</p>
                <Button size="sm" onPress={clearFilters}>
                  {t('list.empty.clear')}
                </Button>
              </div>
            )}
          >
            {visible.map((prompt) => {
              const playing = player.active?.id === prompt.id;
              return (
                <Row key={prompt.id} id={prompt.id} textValue={prompt.name}>
                  <Cell>
                    <span className="flows-prompt-name">{prompt.name}</span>
                  </Cell>
                  <Cell>
                    <Badge>{t(`prompts.languages.${prompt.language}`)}</Badge>
                  </Cell>
                  <Cell>
                    <span className="flows-numeric">{promptDuration(prompt.durationMs)}</span>
                  </Cell>
                  <Cell>
                    {prompt.usedBy.length === 0 ? (
                      <span className="flows-muted">{t('prompts.unused')}</span>
                    ) : (
                      <span className="flows-status">
                        {prompt.usedBy.map((flow) => (
                          <a
                            key={flow.id}
                            href={flowHref(flow.id)}
                            onClick={(event) => {
                              if (event.metaKey || event.ctrlKey || event.shiftKey) return;
                              event.preventDefault();
                              onOpenFlow(flow.id);
                            }}
                          >
                            {flow.name}
                          </a>
                        ))}
                      </span>
                    )}
                  </Cell>
                  <Cell>
                    <time className="flows-nowrap" dateTime={prompt.updatedAt}>
                      {formatTime(prompt.updatedAt, i18n.language)}
                    </time>
                  </Cell>
                  <Cell>
                    <span className="flows-row-actions">
                      <Button
                        size="sm"
                        aria-label={t(playing ? 'prompts.stopNamed' : 'prompts.playNamed', {
                          name: prompt.name,
                        })}
                        onPress={() =>
                          playing
                            ? player.stop()
                            : void player.play(prompt.id, () => api.content(prompt.id))
                        }
                      >
                        {t(playing ? 'prompts.stop' : 'prompts.play')}
                      </Button>
                      {ready.canEdit ? (
                        <>
                          <Button
                            size="sm"
                            aria-label={t('prompts.renameNamed', { name: prompt.name })}
                            onPress={() => {
                              player.stop();
                              setDialog({ kind: 'rename', prompt });
                            }}
                          >
                            {t('prompts.rename')}
                          </Button>
                          <Button
                            size="sm"
                            aria-label={t('prompts.deleteNamed', { name: prompt.name })}
                            onPress={() => {
                              player.stop();
                              setDialog({ kind: 'delete', prompt });
                            }}
                          >
                            {t('prompts.delete')}
                          </Button>
                        </>
                      ) : null}
                    </span>
                  </Cell>
                </Row>
              );
            })}
          </TableBody>
        </Table>
      ) : null}
      {dialog?.kind === 'upload' && ready ? (
        <UploadPromptDialog
          api={api}
          maxSeconds={ready.limits.maxSeconds}
          onClose={() => setDialog(null)}
          onDone={(prompt) => done(t('prompts.upload.done', { name: prompt.name }))}
        />
      ) : null}
      {dialog?.kind === 'rename' ? (
        <RenamePromptDialog
          api={api}
          prompt={ready?.prompts.find((item) => item.id === dialog.prompt.id) ?? dialog.prompt}
          onClose={() => setDialog(null)}
          onDone={(name) => done(t('prompts.renameDone', { name }))}
          onConflict={load}
        />
      ) : null}
      {dialog?.kind === 'delete' ? (
        <DeletePromptDialog
          api={api}
          prompt={dialog.prompt}
          onClose={() => setDialog(null)}
          onDone={() => done(t('prompts.deleteDone', { name: dialog.prompt.name }))}
          onRefused={load}
        />
      ) : null}
    </section>
  );
}

function UploadPromptDialog({
  api,
  maxSeconds,
  onClose,
  onDone,
}: {
  api: VoicePromptApi;
  maxSeconds: number;
  onClose: () => void;
  onDone: (prompt: VoicePrompt) => void;
}) {
  const { t, i18n } = useTranslation('flows');
  const [file, setFile] = useState<(Converted & { fileName: string }) | null>(null);
  const [problem, setProblem] = useState<{ kind: PromptProblem; fileName: string } | null>(null);
  const [name, setName] = useState('');
  const [named, setNamed] = useState(false);
  const [language, setLanguage] = useState<FlowLanguage>(
    i18n.language.startsWith('en') ? 'en' : 'th',
  );
  const [busy, setBusy] = useState<'converting' | 'saving' | null>(null);
  const [error, setError] = useState<{ field?: string; text: string } | null>(null);
  const player = usePlayer((failure) => setError({ text: promptError(t, failure) }));

  const choose = async (picked: File) => {
    player.stop();
    setBusy('converting');
    setError(null);
    setProblem(null);
    setFile(null);
    const result = await convertPrompt(picked, maxSeconds);
    setBusy(null);
    if (!result.ok) {
      setProblem({ kind: result.problem, fileName: picked.name });
      return;
    }
    setFile({ ...result, fileName: picked.name });
    // a name the person typed stays when they pick another file
    if (!named) setName(promptNameOf(picked.name));
  };

  const submit = () => {
    if (busy || !file) return;
    if (!name.trim()) {
      setError({ field: 'name', text: t('prompts.nameRequired') });
      return;
    }
    player.stop();
    setBusy('saving');
    setError(null);
    api.upload({ name: name.trim(), language, wav: file.wav }).then(onDone, (failure) => {
      setBusy(null);
      setError({
        field: (failure as { field?: string }).field,
        text: promptError(t, failure),
      });
    });
  };
  const playing = player.active !== null;
  const form = useFocusInvalid(error);

  return (
    <Dialog
      isOpen
      onOpenChange={(open) => (!open && busy !== 'saving' ? onClose() : undefined)}
      title={t('prompts.upload.title')}
      footer={() => (
        <>
          <Button onPress={onClose} isDisabled={busy === 'saving'}>
            {t('create.cancel')}
          </Button>
          <Button
            variant="primary"
            onPress={submit}
            isPending={busy === 'saving'}
            isDisabled={busy === 'converting' || !file}
          >
            {t(busy === 'saving' ? 'prompts.upload.saving' : 'prompts.upload.submit')}
          </Button>
        </>
      )}
    >
      <form
        ref={form}
        className="flows-form"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <p className="flows-muted">
          {t('prompts.upload.intro', { minutes: Math.floor(maxSeconds / 60) })}
        </p>
        <div className="flow-import-file">
          <FileTrigger
            acceptedFileTypes={['audio/*']}
            onSelect={(files) => {
              const picked = files?.[0];
              if (picked) void choose(picked);
            }}
          >
            <Button isPending={busy === 'converting'} isDisabled={busy === 'saving'}>
              {t(file ? 'transfer.chooseAgain' : 'prompts.upload.choose')}
            </Button>
          </FileTrigger>
          <span className="flows-muted" aria-live="polite">
            {busy === 'converting'
              ? t('prompts.upload.converting')
              : file
                ? `${file.fileName} · ${promptDuration(file.durationMs)}`
                : (problem?.fileName ?? t('transfer.noFile'))}
          </span>
        </div>
        {problem ? (
          <p className="flows-error" role="alert">
            {t(`prompts.problem.${problem.kind}`, { minutes: Math.floor(maxSeconds / 60) })}
          </p>
        ) : null}
        {file ? (
          <>
            <div className="flow-import-file">
              <Button
                size="sm"
                onPress={() =>
                  playing ? player.stop() : void player.play('new', () => Promise.resolve(file.wav))
                }
              >
                {t(playing ? 'prompts.stop' : 'prompts.play')}
              </Button>
              <span className="flows-muted">{t('prompts.upload.preview')}</span>
            </div>
            <TextField
              autoFocus
              label={t('prompts.col.name')}
              value={name}
              onChange={(value) => {
                setName(value);
                setNamed(true);
                setError((current) => (current?.field === 'name' ? null : current));
              }}
              maxLength={80}
              isRequired
              isDisabled={busy === 'saving'}
              validationBehavior="aria"
              isInvalid={error?.field === 'name'}
              errorMessage={error?.field === 'name' ? error.text : undefined}
            />
            <Select
              label={t('prompts.language')}
              selectedKey={language}
              description={t('prompts.upload.languageHelp')}
              onSelectionChange={(key) => {
                setLanguage(key as FlowLanguage);
                // a name is taken within one language only
                setError((current) => (current?.field === 'name' ? null : current));
              }}
              isDisabled={busy === 'saving'}
              options={(['th', 'en'] as const).map((id) => ({
                id,
                label: t(`prompts.languages.${id}`),
              }))}
            />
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

function RenamePromptDialog({
  api,
  prompt,
  onClose,
  onDone,
  onConflict,
}: {
  api: VoicePromptApi;
  prompt: VoicePrompt;
  onClose: () => void;
  onDone: (name: string) => void;
  /** loads the list again, so `prompt` becomes the saved one */
  onConflict: () => Promise<void>;
}) {
  const { t } = useTranslation('flows');
  const [name, setName] = useState(prompt.name);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const form = useFocusInvalid(error);
  const submit = () => {
    if (busy) return;
    if (!name.trim()) {
      setError(t('prompts.nameRequired'));
      return;
    }
    if (name.trim() === prompt.name) {
      onClose();
      return;
    }
    setBusy(true);
    api.rename(prompt.id, { name: name.trim(), expectedUpdatedAt: prompt.updatedAt }).then(
      (saved) => onDone(saved.name),
      async (failure) => {
        const conflict = (failure as { code?: string }).code === 'REVISION_CONFLICT';
        if (conflict) await onConflict();
        setBusy(false);
        setError(conflict ? t('prompts.renameConflict') : promptError(t, failure));
      },
    );
  };
  return (
    <Dialog
      isOpen
      onOpenChange={(open) => (!open && !busy ? onClose() : undefined)}
      title={t('prompts.renameTitle')}
      footer={() => (
        <>
          <Button onPress={onClose} isDisabled={busy}>
            {t('create.cancel')}
          </Button>
          <Button variant="primary" onPress={submit} isPending={busy}>
            {t('prompts.renameSubmit')}
          </Button>
        </>
      )}
    >
      <form
        ref={form}
        className="flows-form"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <p className="flows-muted flows-break">
          {t('prompts.renameCurrent', { name: prompt.name })}
        </p>
        <TextField
          autoFocus
          label={t('prompts.col.name')}
          value={name}
          onChange={(value) => {
            setName(value);
            setError(null);
          }}
          maxLength={80}
          isRequired
          validationBehavior="aria"
          isInvalid={error !== null}
          errorMessage={error ?? undefined}
        />
      </form>
    </Dialog>
  );
}

function DeletePromptDialog({
  api,
  prompt,
  onClose,
  onDone,
  onRefused,
}: {
  api: VoicePromptApi;
  prompt: VoicePrompt;
  onClose: () => void;
  onDone: () => void;
  onRefused: () => void;
}) {
  const { t } = useTranslation('flows');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const used = prompt.usedBy.length > 0;
  const submit = () => {
    if (busy) return;
    setBusy(true);
    api.remove(prompt.id).then(onDone, (failure) => {
      setBusy(false);
      setError(promptError(t, failure));
      onRefused();
    });
  };
  return (
    <Dialog
      isOpen
      onOpenChange={(open) => (!open && !busy ? onClose() : undefined)}
      title={t(used ? 'prompts.deleteBlockedTitle' : 'prompts.deleteTitle')}
      footer={() =>
        used ? (
          <Button onPress={onClose}>{t('prompts.close')}</Button>
        ) : (
          <>
            <Button onPress={onClose} isDisabled={busy}>
              {t('create.cancel')}
            </Button>
            <Button variant="danger" onPress={submit} isPending={busy}>
              {t('prompts.delete')}
            </Button>
          </>
        )
      }
    >
      <p className="flows-break">
        {used
          ? t('prompts.deleteBlocked', {
              name: prompt.name,
              flows: prompt.usedBy.map((flow) => flow.name).join(', '),
            })
          : t('prompts.deleteConfirm', { name: prompt.name })}
      </p>
      {error ? (
        <p className="flows-error" role="alert">
          {error}
        </p>
      ) : null}
    </Dialog>
  );
}
