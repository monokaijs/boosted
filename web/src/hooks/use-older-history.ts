import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react';
import { useQueryClient, type QueryKey } from '@tanstack/react-query';
import { preserveHistoryPrepend, mergeHistory, type HistoryPage } from '@/lib/history';

export function useOlderHistory<Message extends { id: string | number; sequence?: number }, Page extends HistoryPage<Message>>({ queryKey, page, load, scroller, beforeLoad }: {
  queryKey: QueryKey; page?: Page; load(cursor: string): Promise<HistoryPage<Message>>; scroller(): HTMLElement | null; beforeLoad?(): void;
}) {
  const client = useQueryClient();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const inFlight = useRef(false);
  const scope = JSON.stringify(queryKey);
  const active = useRef<object | undefined>(undefined);
  const stopPreserving = useRef<(() => void) | undefined>(undefined);
  useLayoutEffect(() => {
    active.current = {}; inFlight.current = false; setLoading(false); setError(undefined);
    return () => { active.current = undefined; stopPreserving.current?.(); };
  }, [scope]);
  async function loadOlder() {
    const cachedCursor = client.getQueryData<Page>(queryKey)?.olderCursor;
    const cursor = cachedCursor === undefined ? page?.olderCursor : cachedCursor;
    const requestScope = active.current;
    if (!cursor || !requestScope || inFlight.current) return;
    const node = scroller();
    inFlight.current = true;
    beforeLoad?.();
    setLoading(true); setError(undefined);
    try {
      const older = await load(cursor);
      if (active.current !== requestScope) return;
      const current = client.getQueryData<Page>(queryKey);
      const known = new Set(current?.messages.map((message) => message.id));
      stopPreserving.current?.();
      if (node) stopPreserving.current = preserveHistoryPrepend(node, new Set(older.messages.filter((message) => !known.has(message.id)).map((message) => String(message.id))));
      client.setQueryData<Page>(queryKey, (current) => current ? { ...current, messages: mergeHistory(older.messages, current.messages), olderCursor: older.olderCursor ?? null } : current);
    } catch (cause) {
      if (active.current === requestScope) setError(cause instanceof Error ? cause.message : 'Unable to load earlier messages.');
    } finally {
      if (active.current === requestScope) { inFlight.current = false; setLoading(false); }
    }
  }

  const hasOlder = Boolean(page?.olderCursor);
  const getScroller = useEffectEvent(scroller);
  const loadOnScroll = useEffectEvent(() => { if (!error) void loadOlder(); });
  useEffect(() => {
    if (!hasOlder) return;
    const node = getScroller();
    if (!node) return;

    let previousTop = Math.max(0, node.scrollTop);
    let touchStart: number | undefined;
    const onScroll = () => {
      const top = Math.max(0, node.scrollTop);
      const scrollingUp = top < previousTop;
      previousTop = top;
      if (scrollingUp && top <= 64) loadOnScroll();
    };
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey && event.deltaY < 0 && node.scrollTop <= 0) loadOnScroll();
    };
    const onTouchStart = (event: TouchEvent) => {
      touchStart = node.scrollTop <= 0 && event.touches.length === 1 ? event.touches[0].clientY : undefined;
    };
    const onTouchMove = (event: TouchEvent) => {
      if (touchStart === undefined || node.scrollTop > 0 || event.touches.length !== 1 || event.touches[0].clientY - touchStart < 8) return;
      touchStart = undefined;
      loadOnScroll();
    };

    node.addEventListener('scroll', onScroll, { passive: true });
    node.addEventListener('wheel', onWheel, { passive: true });
    node.addEventListener('touchstart', onTouchStart, { passive: true });
    node.addEventListener('touchmove', onTouchMove, { passive: true });
    return () => {
      node.removeEventListener('scroll', onScroll);
      node.removeEventListener('wheel', onWheel);
      node.removeEventListener('touchstart', onTouchStart);
      node.removeEventListener('touchmove', onTouchMove);
    };
  }, [hasOlder, scope]);

  return { loading, error, loadOlder };
}
