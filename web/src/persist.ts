// Device-local terminal cache.
//
// Why: oterm only remembered *preferences* (theme, font, active session id). The
// terminal itself lives on the server, so every attach — a reload, a session
// switch, or the same user opening the page on another device — started from
// `term.reset()` + a full `capture-pane` snapshot. Measured on the live d2
// backend (iPhone 13 viewport): each of those events was exactly 1 fullReset
// chunk + 1 `term.reset()`, and a shell with history ships 15–35 KiB per event.
//
// This cache stores the rendered screen (xterm serialization) together with the
// byte offset it corresponds to, per browser, so:
//   * a reload paints immediately from disk and then only receives the delta;
//   * switching back to a session costs no server round-trip and no reset;
//   * each device keeps its own cache (phones and desktops never fight).
//
// Correctness rules:
//   * the cache is *only* a head start — a server snapshot always overwrites it;
//   * `seq` is the parsed byte offset at save time; if it is greater than the
//     session's `end_seq` (server restarted, ring reset) the cache is discarded;
//   * anything over the size cap, corrupt, or older than the TTL is ignored.

const DB_NAME = "oterm";
const DB_VERSION = 1;
const STORE = "session-cache";
const TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** Serialized screens above this are not worth the quota/parse cost. The
 * attach snapshot now carries 8000 lines of history (measured ~360-400 KiB
 * on real panes, more with heavy escapes), so the cap leaves headroom for
 * the deep local buffer that makes phone scrolling network-free. */
export const MAX_CACHE_BYTES = 1024 * 1024;
const MAX_ENTRIES = 4;

export interface SessionCacheEntry {
  id: string;
  /** Byte offset the snapshot ends at (the server's own `end_seq`). */
  seq: string;
  /**
   * The raw bytes of a server snapshot (`capture-pane` replay). Only
   * server-authored state is cached: a locally serialized screen can disagree
   * with the pane (reflow, prediction, mid-write capture) and replaying it
   * duplicates or re-wraps lines.
   */
  data: Uint8Array;
  cols: number;
  rows: number;
  /** Lines scrolled up from the bottom, so the reading position survives too. */
  scrollBack?: number;
  savedAt: number;
}

let sharedDbPromise: Promise<IDBDatabase | null> | null = null;
let savesSincePrune = 0;

function openDb(): Promise<IDBDatabase | null> {
  if (sharedDbPromise) return sharedDbPromise;
  sharedDbPromise = new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE)) {
          db.createObjectStore(STORE, { keyPath: "id" });
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => {
          db.close();
          sharedDbPromise = null;
        };
        db.onclose = () => {
          sharedDbPromise = null;
        };
        resolve(db);
      };
      req.onerror = () => {
        sharedDbPromise = null;
        resolve(null);
      };
      req.onblocked = () => {
        sharedDbPromise = null;
        resolve(null);
      };
    } catch {
      sharedDbPromise = null;
      resolve(null); // private mode / indexedDB disabled: run without a cache
    }
  });
  return sharedDbPromise;
}

function tx<T>(mode: IDBTransactionMode, fn: (store: IDBObjectStore) => IDBRequest<T>): Promise<T | null> {
  return openDb().then(
    (db) =>
      new Promise<T | null>((resolve) => {
        if (!db) return resolve(null);
        try {
          const t = db.transaction(STORE, mode);
          const req = fn(t.objectStore(STORE));
          req.onsuccess = () => resolve(req.result ?? null);
          req.onerror = () => resolve(null);
        } catch {
          sharedDbPromise = null;
          resolve(null);
        }
      })
  );
}

export async function loadSessionCache(id: string): Promise<SessionCacheEntry | null> {
  const entry = await tx<SessionCacheEntry>("readonly", (s) => s.get(id));
  if (!entry || !(entry.data instanceof Uint8Array) || typeof entry.seq !== "string") return null;
  if (Date.now() - (entry.savedAt ?? 0) > TTL_MS) return null;
  if (entry.data.length > MAX_CACHE_BYTES) return null;
  return entry;
}

export async function saveSessionCache(entry: SessionCacheEntry): Promise<void> {
  if (entry.data.length > MAX_CACHE_BYTES) return;
  await tx("readwrite", (s) => s.put(entry));
  savesSincePrune += 1;
  if (savesSincePrune >= 5) {
    savesSincePrune = 0;
    await pruneSessionCache();
  }
}

export async function dropSessionCache(id: string): Promise<void> {
  await tx("readwrite", (s) => s.delete(id));
}

/** Keeps the newest MAX_ENTRIES entries; stale/corrupt rows are removed. */
async function pruneSessionCache(): Promise<void> {
  const keys = await tx<IDBValidKey[]>("readonly", (s) => s.getAllKeys());
  if (!keys || keys.length <= MAX_ENTRIES) return;
  const all = await tx<SessionCacheEntry[]>("readonly", (s) => s.getAll());
  if (!all || all.length <= MAX_ENTRIES) return;
  const now = Date.now();
  const stale = all
    .filter((e) => !e || typeof e.savedAt !== "number" || now - e.savedAt > TTL_MS)
    .map((e) => e?.id)
    .filter((id): id is string => typeof id === "string");
  const byAge = all
    .filter((e) => e && typeof e.savedAt === "number")
    .sort((a, b) => b.savedAt - a.savedAt)
    .slice(MAX_ENTRIES)
    .map((e) => e.id);
  for (const id of [...stale, ...byAge]) {
    await tx("readwrite", (s) => s.delete(id));
  }
}
