import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from '@d-contact/i18n/react';
import { Button } from '@d-contact/ui-react';

const PREVIEW_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'];

/**
 * The type to show a file as, or undefined when it can only be downloaded. The blob takes its type from
 * this list and never from the response: a blob URL runs on the Workspace origin, so an HTML type would be script.
 */
export function previewType(file: { contentType?: string }): string | undefined {
  const type = PREVIEW_TYPES.find((allowed) => allowed === file.contentType);
  return type === 'application/pdf' && !navigator.pdfViewerEnabled ? undefined : type;
}

/** Shown in the conversation and not in a dialog, so an incoming call stays in reach */
export function FilePreview({
  file,
  load,
}: {
  file: { id: string; fileName: string; contentType?: string };
  load: (signal: AbortSignal) => Promise<Blob>;
}) {
  const { t } = useTranslation('workspace');
  const [url, setUrl] = useState<string>();
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const box = useRef<HTMLDivElement>(null);
  const loadFile = useRef(load);
  loadFile.current = load;
  const type = previewType(file);

  useEffect(() => {
    if (!type) return;
    const controller = new AbortController();
    let object: string | undefined;
    setUrl(undefined);
    setFailed(false);
    loadFile
      .current(controller.signal)
      .then((bytes) => {
        if (controller.signal.aborted) return;
        object = URL.createObjectURL(new Blob([bytes], { type }));
        setUrl(object);
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true);
      });
    return () => {
      controller.abort();
      if (object) URL.revokeObjectURL(object);
    };
  }, [file.id, type, attempt]);

  // The box keeps one size in every state, so one scroll on opening is enough and loading never moves the page
  useLayoutEffect(() => {
    box.current?.parentElement?.scrollIntoView({ block: 'nearest' });
  }, []);

  return (
    <div
      className="internal-chat-preview"
      ref={box}
      tabIndex={-1}
      role="group"
      aria-live="off"
      aria-label={t('internalChat.previewOf', { name: file.fileName })}
    >
      {failed ? (
        <>
          <p role="status">{t('internalChat.previewFailed', { name: file.fileName })}</p>
          <Button
            size="sm"
            onPress={() => {
              // the retry button goes away while loading, so focus stays on the preview
              box.current?.focus();
              setAttempt(attempt + 1);
            }}
          >
            {t('internalChat.retry')}
          </Button>
        </>
      ) : !url ? (
        <p role="status">{t('internalChat.previewLoading')}</p>
      ) : type === 'application/pdf' ? (
        <iframe
          className="internal-chat-preview-document"
          src={`${url}#navpanes=0&view=FitH`}
          title={file.fileName}
        />
      ) : (
        <img
          className="internal-chat-preview-image"
          src={url}
          alt={file.fileName}
          onError={() => setFailed(true)}
        />
      )}
    </div>
  );
}
