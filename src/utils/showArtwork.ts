import { useEffect, useState } from 'react';

const CACHE_STORAGE_KEY = 'podcut_show_artwork_cache_v1';
const HIT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MISS_TTL_MS = 60 * 60 * 1000;

interface CacheEntry {
  url: string | null;
  ts: number;
}

const memoryCache = new Map<string, CacheEntry>();
const inFlightRequests = new Map<string, Promise<string | null>>();
const subscribers = new Set<() => void>();
let storageHydrated = false;

const GENERIC_SHOW_KEYS = new Set([
  '',
  'general podcasts',
  'global network sponsor',
  'unknown',
  'unknown show',
  'unknown podcast',
  'podcast rss feed',
  'podcast show',
  'google drive',
  'podcut studio library',
  'shows',
  'rss feeds',
]);

export function normalizeShowArtworkKey(showName?: string | null): string {
  return String(showName || '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export function isGenericShowArtworkName(showName?: string | null): boolean {
  const key = normalizeShowArtworkKey(showName);
  return GENERIC_SHOW_KEYS.has(key);
}

function hydrateFromStorage(): void {
  if (storageHydrated || typeof window === 'undefined') return;
  storageHydrated = true;
  try {
    const raw = window.localStorage.getItem(CACHE_STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as Record<string, CacheEntry>;
    const now = Date.now();
    for (const [k, v] of Object.entries(parsed || {})) {
      if (!v || typeof v.ts !== 'number') continue;
      const ttl = v.url ? HIT_TTL_MS : MISS_TTL_MS;
      if (now - v.ts < ttl) {
        memoryCache.set(k, v);
      }
    }
  } catch {
    // ignore storage errors
  }
}

function persistToStorage(): void {
  if (typeof window === 'undefined') return;
  try {
    const obj: Record<string, CacheEntry> = {};
    const entries = Array.from(memoryCache.entries()).slice(-120);
    for (const [k, v] of entries) {
      obj[k] = v;
    }
    window.localStorage.setItem(CACHE_STORAGE_KEY, JSON.stringify(obj));
  } catch {
    // ignore quota errors
  }
}

function notifySubscribers(): void {
  for (const listener of subscribers) {
    try {
      listener();
    } catch {
      // ignore subscriber errors
    }
  }
}

export function seedShowArtworkCache(
  showName?: string | null,
  artworkUrl?: string | null
): void {
  hydrateFromStorage();
  const cleanUrl = String(artworkUrl || '').trim();
  if (!cleanUrl || !/^https?:\/\//i.test(cleanUrl)) return;
  if (isGenericShowArtworkName(showName)) return;
  const key = normalizeShowArtworkKey(showName);
  if (!key) return;
  const existing = memoryCache.get(key);
  if (existing?.url === cleanUrl) return;
  memoryCache.set(key, { url: cleanUrl, ts: Date.now() });
  persistToStorage();
  notifySubscribers();
}

export function getCachedShowArtwork(
  showName?: string | null
): string | null | undefined {
  hydrateFromStorage();
  if (isGenericShowArtworkName(showName)) return null;
  const key = normalizeShowArtworkKey(showName);
  if (!key) return null;
  const entry = memoryCache.get(key);
  if (!entry) return undefined;
  const ttl = entry.url ? HIT_TTL_MS : MISS_TTL_MS;
  if (Date.now() - entry.ts >= ttl) {
    memoryCache.delete(key);
    return undefined;
  }
  return entry.url;
}

export async function resolveShowArtworkUrl(
  showName?: string | null
): Promise<string | null> {
  hydrateFromStorage();
  const trimmed = String(showName || '').trim();
  if (!trimmed || isGenericShowArtworkName(trimmed)) return null;

  const cached = getCachedShowArtwork(trimmed);
  if (cached !== undefined) return cached;

  const key = normalizeShowArtworkKey(trimmed);
  const inFlight = inFlightRequests.get(key);
  if (inFlight) return inFlight;

  const promise = (async (): Promise<string | null> => {
    try {
      const res = await fetch(
        `/api/artwork/resolve?showName=${encodeURIComponent(trimmed)}`
      );
      let url: string | null = null;
      if (res.ok) {
        const data = (await res.json()) as { artworkUrl?: string | null };
        if (
          typeof data.artworkUrl === 'string' &&
          /^https?:\/\//i.test(data.artworkUrl.trim())
        ) {
          url = data.artworkUrl.trim();
        }
      }
      memoryCache.set(key, { url, ts: Date.now() });
      persistToStorage();
      notifySubscribers();
      return url;
    } catch {
      return null;
    } finally {
      inFlightRequests.delete(key);
    }
  })();

  inFlightRequests.set(key, promise);
  return promise;
}

export function useShowArtwork(
  showName?: string | null,
  explicitUrl?: string | null
): string | undefined {
  const cleanExplicit =
    typeof explicitUrl === 'string' && /^https?:\/\//i.test(explicitUrl.trim())
      ? explicitUrl.trim()
      : undefined;

  const [, setVersion] = useState(0);

  useEffect(() => {
    if (cleanExplicit && showName) {
      seedShowArtworkCache(showName, cleanExplicit);
    }
  }, [showName, cleanExplicit]);

  useEffect(() => {
    const onUpdate = () => setVersion((v) => v + 1);
    subscribers.add(onUpdate);
    return () => {
      subscribers.delete(onUpdate);
    };
  }, []);

  const cached = !cleanExplicit ? getCachedShowArtwork(showName) : undefined;

  useEffect(() => {
    if (cleanExplicit) return;
    if (!showName || isGenericShowArtworkName(showName)) return;
    if (cached === undefined) {
      void resolveShowArtworkUrl(showName);
    }
  }, [showName, cleanExplicit, cached]);

  if (cleanExplicit) return cleanExplicit;
  return cached || undefined;
}
