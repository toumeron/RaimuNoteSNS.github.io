import { supabase } from '@/lib/supabase';
import backgroundStyles from "@/background.css?inline";
import { useQuery,useQueryClient } from '@tanstack/react-query';
import { useEffect,useInsertionEffect,useLayoutEffect,useSyncExternalStore } from 'react';
import { useLocation } from 'react-router-dom';

/** Observe the existing sticky position; never move tabs or change header behavior. */
 function updateTabPinnedState(sentinel: HTMLElement | null): void {
  const tabs = sentinel?.nextElementSibling as HTMLElement | null;
  if (!sentinel || !tabs?.matches('[data-lime-profile-tabs-header], [data-community-tab-header]')) return;
  const style = getComputedStyle(tabs);
  const inset = Number.parseFloat(style.top);
  const pinned = style.position === 'sticky' && Number.isFinite(inset)
    && sentinel.getBoundingClientRect().top <= inset + 1
    && Math.abs(tabs.getBoundingClientRect().top - inset) <= 1;
  if (pinned) tabs.dataset.limeTabsPinned = 'true';
  else delete tabs.dataset.limeTabsPinned;
}

 function clearTabPinnedState(sentinel: HTMLElement | null): void {
  const tabs = sentinel?.nextElementSibling as HTMLElement | null;
  if (tabs) delete tabs.dataset.limeTabsPinned;
}

let enabled = false;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
const snapshot = () => enabled;
const serverSnapshot = () => false;

/** The image owner switches CSS and mode-dependent markup together. */
 function setAppBackgroundMode(next: boolean): void {
  if (next) document.documentElement.dataset.limeAppBackground = 'true';
  else delete document.documentElement.dataset.limeAppBackground;
  if (enabled === next) return;
  enabled = next;
  for (const listener of listeners) listener();
}

export function useAppBackgroundMode(): boolean {
  return useSyncExternalStore(subscribe, snapshot, serverSnapshot);
}

const backgroundKey = (owner: string) => ['appearance', 'background', owner] as const;
const storageKey = (owner: string) => `lime_background:${owner}`;

function safeBackground(value: unknown): string | null {
  if (typeof value !== 'string' || !value) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' ? url.href : null;
  } catch { return null; }
}

/** One background owner across routes, including direct links and account switches. */
export function useAppBackground(owner?: string, enabled = true) {
  const client = useQueryClient();
  const query = useQuery({
    queryKey: backgroundKey(owner ?? ''),
    enabled: !!owner && enabled,
    queryFn: async ({ signal }) => {
      const { data, error } = await supabase.from('profiles')
        .select('timeline_background_url').eq('id', owner!).abortSignal(signal).maybeSingle();
      if (error) throw error;
      return safeBackground(data?.timeline_background_url);
    },
    staleTime: 5 * 60_000,
  });

  useEffect(() => {
    if (!owner) return;
    const update = (detail?: { url?: unknown; owner?: string }) => {
      if (!detail || detail.owner !== owner) return;
      // Cancel an older profile read so it cannot undo a just-saved background.
      void client.cancelQueries({ queryKey: backgroundKey(owner), exact: true });
      client.setQueryData(backgroundKey(owner), safeBackground(detail.url));
    };
    const changed = (event: Event) => update((event as CustomEvent).detail);
    window.addEventListener('timeline-background-changed', changed);
    const channel = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel('timeline-background');
    if (channel) channel.onmessage = event => update(event.data);
    return () => {
      window.removeEventListener('timeline-background-changed', changed);
      channel?.close();
    };
  }, [owner, client]);

  useLayoutEffect(() => {
    let url = owner && enabled ? query.data : null;
    if (owner && url === undefined) {
      try { url = safeBackground(localStorage.getItem(storageKey(owner))); } catch { /* Storage may be unavailable. */ }
    }
    const root = document.documentElement;
    let active = true;
    const clear = () => {
      setAppBackgroundMode(false);
      root.style.removeProperty('--lime-app-background-image');
    };
    const apply = () => {
      if (!active || !url) return;
      root.style.setProperty('--lime-app-background-image', `url(${JSON.stringify(url)})`);
      setAppBackgroundMode(true);
    };
    // An absent, broken or still-loading image must keep the original appearance.
    clear();
    let image: HTMLImageElement | undefined;
    if (url) {
      image = new Image();
      image.onload = apply;
      image.onerror = () => { if (active) clear(); };
      image.src = url;
      if (image.complete && image.naturalWidth > 0) apply();
    }
    if (enabled && owner && query.data !== undefined) {
      try {
        if (url) localStorage.setItem(storageKey(owner), url);
        else localStorage.removeItem(storageKey(owner));
      } catch { /* The background still works without persistent cache. */ }
    }
    return () => {
      active = false;
      if (image) { image.onload = null; image.onerror = null; }
      clear();
    };
  }, [owner, query.data, enabled]);
}

/** The default application never installs background-specific styles or observers. */
export function AppBackgroundAppearance() {
  const enabled = useAppBackgroundMode();
  const { pathname } = useLocation();

  useInsertionEffect(() => {
    if (!enabled) return;
    const style = document.createElement('style');
    style.dataset.limeBackgroundStyles = 'true';
    style.textContent = backgroundStyles;
    document.head.append(style);
    return () => style.remove();
  }, [enabled]);

  useLayoutEffect(() => {
    if (!enabled) return;
    let frame = 0;
    const sentinels = new Set<HTMLElement>();
    const update = () => {
      frame = 0;
      for (const sentinel of sentinels) clearTabPinnedState(sentinel);
      sentinels.clear();
      document.querySelectorAll<HTMLElement>('[data-lime-profile-tabs-header], [data-community-tab-header]').forEach(tabs => {
        const sentinel = tabs.previousElementSibling;
        if (sentinel instanceof HTMLElement) {
          sentinels.add(sentinel);
          updateTabPinnedState(sentinel);
        }
      });
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(update); };
    // Lazy route content may mount after this extension; observe insertions only.
    const observer = new MutationObserver(schedule);
    const root = document.getElementById('root');
    if (root) observer.observe(root, { childList: true, subtree: true });
    update();
    window.addEventListener('scroll', schedule, { passive: true });
    window.addEventListener('resize', schedule);
    window.visualViewport?.addEventListener('scroll', schedule, { passive: true });
    window.visualViewport?.addEventListener('resize', schedule);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      for (const sentinel of sentinels) clearTabPinnedState(sentinel);
      window.removeEventListener('scroll', schedule);
      window.removeEventListener('resize', schedule);
      window.visualViewport?.removeEventListener('scroll', schedule);
      window.visualViewport?.removeEventListener('resize', schedule);
    };
  }, [enabled, pathname]);

  return null;
}
