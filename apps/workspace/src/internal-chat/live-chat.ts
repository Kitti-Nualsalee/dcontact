import { useEffect, useState } from 'react';

export function useLiveChat(
  enabled: boolean,
  baseUrl: string,
  accessToken: () => string | undefined,
) {
  const [updates] = useState(() => new EventTarget());
  const [unread, setUnread] = useState(0);
  const [attachmentsEnabled, setAttachmentsEnabled] = useState(false);
  useEffect(() => {
    if (!enabled) {
      setUnread(0);
      setAttachmentsEnabled(false);
      return;
    }
    const controller = new AbortController();
    let socket: WebSocket | undefined;
    let retry: number | undefined;
    let flush: number | undefined;
    let refreshing = false;
    let queued = false;
    let delay = 1_000;
    const url = new URL('/api/v1/internal-chat/socket', baseUrl || window.location.origin);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';

    function refresh() {
      const token = accessToken();
      if (!token) {
        setUnread(0);
        setAttachmentsEnabled(false);
        return;
      }
      if (refreshing) {
        queued = true;
        return;
      }
      refreshing = true;
      void fetch(new URL('/api/v1/internal-chat/unread', baseUrl || window.location.origin), {
        headers: { authorization: `Bearer ${token}` },
        signal: controller.signal,
      })
        .then(async (response) => {
          if (controller.signal.aborted) return;
          if (response.status === 401 || response.status === 403) {
            setUnread(0);
            setAttachmentsEnabled(false);
            return;
          }
          if (!response.ok) return;
          const { count, attachments } = (await response.json()) as {
            count?: number;
            attachments?: boolean;
          };
          if (!controller.signal.aborted) setAttachmentsEnabled(attachments === true);
          if (
            !controller.signal.aborted &&
            typeof count === 'number' &&
            Number.isSafeInteger(count) &&
            count >= 0
          )
            setUnread(count);
        })
        .catch(() => undefined)
        .finally(() => {
          refreshing = false;
          if (queued && !controller.signal.aborted) {
            queued = false;
            refresh();
          }
        });
    }

    function schedule() {
      if (flush !== undefined) return;
      flush = window.setTimeout(() => {
        flush = undefined;
        refresh();
        updates.dispatchEvent(new Event('changed'));
      }, 150);
    }

    function connect() {
      if (controller.signal.aborted) return;
      const access = accessToken();
      if (access) {
        const opened = new WebSocket(url);
        socket = opened;
        opened.addEventListener('open', () => {
          if (!controller.signal.aborted) opened.send(JSON.stringify({ accessToken: access }));
        });
        opened.addEventListener('message', (event) => {
          if (controller.signal.aborted || event.data !== '{"type":"chat.changed"}') return;
          delay = 1_000;
          schedule();
        });
        opened.addEventListener('close', () => {
          if (controller.signal.aborted) return;
          reconnect();
        });
      } else {
        reconnect();
      }
    }

    function reconnect() {
      retry = window.setTimeout(connect, delay);
      delay = Math.min(delay * 2, 30_000);
    }

    refresh();
    connect();
    const fallback = window.setInterval(refresh, 15_000);
    return () => {
      controller.abort();
      socket?.close();
      window.clearTimeout(retry);
      window.clearTimeout(flush);
      window.clearInterval(fallback);
    };
  }, [enabled, baseUrl, accessToken, updates]);
  return { updates, unread, attachmentsEnabled };
}
