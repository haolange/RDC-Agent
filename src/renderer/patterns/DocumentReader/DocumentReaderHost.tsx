import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { useWorkspace } from '../../lib/workspace';
import { useI18n } from '../../i18n';
import { readConversationDocument } from '../../hooks/conversationPreview';
import { useAsyncValue } from '../../lib/useAsyncValue';
import { useProjectStore } from '../../stores/projectStore';
import { ReadingSheet } from '../../ui/ReadingSheet';
import { Skeleton } from '../../ui/Skeleton';
import { FailureAlert } from '../FailureAlert';
import { MarkdownSourceProvider } from '../Markdown/markdownSources';
import { MessageMarkdown } from '../Markdown/MessageMarkdown';
import { displayLocalPath } from '../Markdown/localReference';
import { DocumentReaderContext, type DocumentRequest } from './documentReaderContext';
import './DocumentReader.css';

const NO_SOURCES: never[] = [];
const fileName = (path: string) => path.slice(path.lastIndexOf('/') + 1) || path;
const folderOf = (path: string) => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '');

export function DocumentReaderSheet({
  open,
  request,
  onClose,
  onExited,
}: {
  open: boolean;
  request: Omit<DocumentRequest, 'trigger'>;
  onClose: () => void;
  onExited: () => void;
}) {
  const { t } = useI18n();
  const [attempt, setAttempt] = useState(0);
  const read = useAsyncValue(JSON.stringify([request.sessionId, request.path, attempt]), async () => {
    const document = await readConversationDocument(request);
    if (!document) throw new Error('The document reader is not available in this window.');
    return document;
  });
  const shownPath = read.status === 'ready' ? read.value.path : displayLocalPath(request.path).replace(/\\/gu, '/');
  const folder = read.status === 'ready' ? folderOf(shownPath) : '';
  return (
    <ReadingSheet
      open={open}
      title={fileName(shownPath)}
      meta={folder || undefined}
      closeLabel={t('chat.documentReaderClose')}
      onClose={onClose}
      onExited={onExited}
      dataTestId="document-reader"
      status={
        read.status === 'error' ? (
          <FailureAlert
            reason={read.error}
            contextKey="chat.documentReaderFailed"
            onRetry={() => setAttempt((value) => value + 1)}
          />
        ) : undefined
      }
    >
      {read.status === 'ready' ? (
        read.value.path.toLowerCase().endsWith('.txt') ? (
          <pre className="document-reader-plain">{read.value.text}</pre>
        ) : (
          <MarkdownSourceProvider sources={NO_SOURCES} sessionId={request.sessionId} documentPath={read.value.path}>
            <MessageMarkdown content={read.value.text} />
          </MarkdownSourceProvider>
        )
      ) : read.status === 'error' ? null : (
        <span className="document-reader-loading" role="status" aria-label={t('chat.documentReaderLoading')}>
          <Skeleton shape="line" count={6} />
        </span>
      )}
    </ReadingSheet>
  );
}

/**
 * One reader for the project documents answers link to. A link inside a document opens in the same reader; closing
 * it returns focus to the link the person first opened, and switching sessions closes it.
 */
export function DocumentReaderHost({ children }: { children: ReactNode }) {
  const [request, setRequest] = useState<Omit<DocumentRequest, 'trigger'> | null>(null);
  const [readerOpen, setReaderOpen] = useState(false);
  const opener = useRef<HTMLElement | null>(null);
  const currentSessionId = useProjectStore((state) => state.currentSessionId);
  const workspace = useWorkspace();
  const open = useCallback(
    (next: DocumentRequest) => {
      if (workspace && next.sessionId === workspace.sessionId) {
        workspace.open({ kind: 'document', path: next.path });
        return;
      }
      // A link followed inside the reader keeps the first link as the place focus returns to.
      if (!opener.current) opener.current = next.trigger;
      setRequest({ sessionId: next.sessionId, path: next.path });
      setReaderOpen(true);
    },
    [workspace],
  );
  const close = useCallback(() => {
    const trigger = opener.current;
    opener.current = null;
    setReaderOpen(false);
    requestAnimationFrame(() => {
      if (trigger?.isConnected) trigger.focus({ preventScroll: true });
    });
  }, []);
  useEffect(() => {
    if (request && request.sessionId !== currentSessionId) close();
  }, [close, currentSessionId, request]);
  const drop = useCallback(() => setRequest(null), []);
  return (
    <DocumentReaderContext.Provider value={open}>
      {children}
      {request ? <DocumentReaderSheet open={readerOpen} request={request} onClose={close} onExited={drop} /> : null}
    </DocumentReaderContext.Provider>
  );
}
