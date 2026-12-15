import { useCallback, useEffect, useState } from 'react';

/**
 * Moves the focus to something that the same state change brings on the page or makes usable. It runs once React has
 * put that change on the page: an animation frame can come before that on a busy computer, and the focus is lost.
 */
export function useFocusAfterRender() {
  const [request, setRequest] = useState<{ find(): HTMLElement | null | undefined }>();
  useEffect(() => request?.find()?.focus(), [request]);
  return useCallback((find: () => HTMLElement | null | undefined) => setRequest({ find }), []);
}
