// Resilient, Range-resumable client download manager with IndexedDB chunk persistence.
// Key guarantees:
// 1. Network I/O drops are caught separately from cancellations and permanent failures and marked
//    as "waiting-network" or "paused" (retryable) — partial bytes and records are NEVER silently lost.
// 2. Resumes from the exact `downloadedBytes` offset via HTTP `Range: bytes=<offset>-<end>` headers.
// 3. Automatically refreshes expired signed download tickets/URLs mid-download without restarting from byte 0.
// 4. Automatically pauses on `offline` and resumes on `online` connectivity changes.

export type DownloadStatus =
  | "queued"
  | "downloading"
  | "paused"
  | "waiting-network"
  | "completed"
  | "failed"
  | "cancelled";

export type DownloadTargetRef =
  | { kind: "movie"; movieId: string }
  | { kind: "episode"; episodeId: string };

export type DownloadRecord = {
  id: string;
  target: DownloadTargetRef;
  filename: string;
  url: string;
  status: DownloadStatus;
  downloadedBytes: number;
  totalBytes: number | null;
  etag: string | null;
  contentType: string;
  chunkCount: number;
  retryCount: number;
  useProxyFallback: boolean;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
};

export type DownloadErrorClassification =
  | { kind: "cancelled"; retryable: false; message: string }
  | { kind: "paused"; retryable: true; message: string }
  | { kind: "auth-expired"; retryable: true; message: string }
  | { kind: "network-io"; retryable: true; offline: boolean; message: string }
  | { kind: "storage-quota"; retryable: false; message: string }
  | { kind: "permanent-failure"; retryable: false; message: string };

export type RefreshDownloadUrlResult =
  | { ok: true; url: string; filename?: string; sizeBytes?: number | null }
  | { ok: false; reason?: string; message?: string };

export type RefreshDownloadUrlFn = (target: DownloadTargetRef) => Promise<RefreshDownloadUrlResult>;

export const DOWNLOAD_CHUNK_BYTES = 4 * 1024 * 1024; // 4 MB chunks balance throughput & mobile resilience
const MAX_UNKNOWN_SIZE_BUFFER_BYTES = 250 * 1024 * 1024; // Refuse buffering unbounded unknown-length files in browser memory/IDB
const MAX_BLOB_FALLBACK_BYTES_LOW_MEM = 512 * 1024 * 1024; // 512 MB fallback limit on <=2 GB devices without OPFS
const MAX_BLOB_FALLBACK_BYTES_DEFAULT = 1536 * 1024 * 1024; // 1.5 GB fallback limit when OPFS is unavailable
const MAX_AUTO_RETRIES = 3;
const AUTO_RETRY_BACKOFFS_MS = [2000, 5000, 10000] as const;

export function getMaxBlobFallbackBytes(deviceMemoryGb?: number): number {
  const mem =
    typeof deviceMemoryGb === "number" && Number.isFinite(deviceMemoryGb)
      ? deviceMemoryGb
      : typeof navigator !== "undefined"
        ? (navigator as Navigator & { deviceMemory?: number }).deviceMemory
        : undefined;
  if (typeof mem === "number" && mem <= 2) {
    return MAX_BLOB_FALLBACK_BYTES_LOW_MEM;
  }
  return MAX_BLOB_FALLBACK_BYTES_DEFAULT;
}

const IDB_NAME = "moviestream-downloads-v1";
const IDB_VERSION = 1;
const STORE_RECORDS = "records";
const STORE_CHUNKS = "chunks";

export function buildDownloadId(target: DownloadTargetRef): string {
  return target.kind === "movie" ? `movie:${target.movieId}` : `episode:${target.episodeId}`;
}

export function isRetryableDownloadStatus(status: DownloadStatus): boolean {
  return status === "paused" || status === "waiting-network" || status === "queued";
}

export function isVisibleInActiveDownloads(status: DownloadStatus): boolean {
  return status !== "cancelled";
}

/**
 * Classifies download exceptions separately so transient network I/O drops are marked
 * paused/waiting-network (retryable) rather than permanent failures.
 */
export function classifyDownloadError(
  error: unknown,
  options: {
    userCancelled?: boolean | undefined;
    userPaused?: boolean | undefined;
    httpStatus?: number | undefined;
    isOnline?: boolean | undefined;
  } = {},
): DownloadErrorClassification {
  if (options.userCancelled) {
    return { kind: "cancelled", retryable: false, message: "Download cancelled." };
  }
  if (options.userPaused) {
    return { kind: "paused", retryable: true, message: "Download paused." };
  }

  const status = options.httpStatus;
  if (typeof status === "number") {
    if (status === 401 || status === 403 || status === 410) {
      return {
        kind: "auth-expired",
        retryable: true,
        message: "Download link expired — refreshing link to resume.",
      };
    }
    if (status === 408 || status === 429 || status >= 500) {
      return {
        kind: "network-io",
        retryable: true,
        offline: options.isOnline === false,
        message: "Temporary server or connection interruption — paused and ready to resume.",
      };
    }
    if (status >= 400 && status < 500) {
      return {
        kind: "permanent-failure",
        retryable: false,
        message:
          status === 404
            ? "This video file is no longer available on the server."
            : `Download could not continue (HTTP ${status}).`,
      };
    }
  }

  const name = error instanceof Error ? error.name : "";
  const msg = error instanceof Error ? error.message : String(error ?? "");

  if (name === "QuotaExceededError" || /quota|storage full|disk full/i.test(msg)) {
    return {
      kind: "storage-quota",
      retryable: false,
      message: "Not enough browser storage space for resumable buffering.",
    };
  }

  const isOffline =
    options.isOnline === false ||
    (typeof navigator !== "undefined" && navigator.onLine === false);

  const looksLikeNetworkIo =
    isOffline ||
    error instanceof TypeError ||
    name === "TimeoutError" ||
    name === "AbortError" ||
    name === "NetworkError" ||
    /failed to fetch|load failed|network|connection|reset|aborted|timeout|timed out|offline|socket|chunked|incomplete|body stream|err_internet|err_network|err_connection/i.test(
      msg,
    );

  if (looksLikeNetworkIo) {
    return {
      kind: "network-io",
      retryable: true,
      offline: isOffline,
      message: isOffline
        ? "Connection lost — paused automatically. Will resume when back online."
        : "Connection interrupted — paused with progress saved.",
    };
  }

  return {
    kind: "permanent-failure",
    retryable: false,
    message: msg || "Download encountered an unexpected error.",
  };
}

export function parseContentRangeTotal(header: string | null): number | null {
  if (!header) return null;
  const m = /^bytes\s+\d+-\d+\/(\d+)$/i.exec(header.trim());
  if (!m?.[1]) return null;
  const total = Number(m[1]);
  return Number.isFinite(total) && total > 0 ? total : null;
}

export function appendProxyParam(url: string): string {
  try {
    const parsed = new URL(
      url,
      typeof window !== "undefined" ? window.location.origin : "https://moviestream.local",
    );
    parsed.searchParams.set("proxy", "1");
    return url.startsWith("/") ? `${parsed.pathname}${parsed.search}` : parsed.toString();
  } catch {
    return url.includes("?") ? `${url}&proxy=1` : `${url}?proxy=1`;
  }
}

export function triggerBrowserSave(url: string, filename: string): void {
  if (typeof document === "undefined") return;
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.rel = "noopener";
  a.style.display = "none";
  document.body.appendChild(a);
  a.click();
  a.remove();
}

// ---------------------------------------------------------------------------
// IndexedDB Storage Adapter (with clean memory fallback for SSR / restricted envs)
// ---------------------------------------------------------------------------

type ChunkStoredData = Blob | ArrayBuffer;

interface ChunkEntry {
  key: string;
  downloadId: string;
  index: number;
  data: ChunkStoredData;
}

let dbPromise: Promise<IDBDatabase | null> | null = null;

function openDownloadDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  if (dbPromise) return dbPromise;

  dbPromise = new Promise((resolve) => {
    try {
      const req = indexedDB.open(IDB_NAME, IDB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_RECORDS)) {
          db.createObjectStore(STORE_RECORDS, { keyPath: "id" });
        }
        if (!db.objectStoreNames.contains(STORE_CHUNKS)) {
          const chunkStore = db.createObjectStore(STORE_CHUNKS, { keyPath: "key" });
          chunkStore.createIndex("byDownloadId", "downloadId", { unique: false });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return dbPromise;
}

async function idbPutRecord(record: DownloadRecord): Promise<void> {
  const db = await openDownloadDb();
  if (!db) return;
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_RECORDS, "readwrite");
    tx.objectStore(STORE_RECORDS).put(record);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("Failed to save download record"));
  });
}

async function idbDeleteRecord(id: string): Promise<void> {
  const db = await openDownloadDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    const tx = db.transaction(STORE_RECORDS, "readwrite");
    tx.objectStore(STORE_RECORDS).delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => resolve();
  });
}

async function idbGetAllRecords(): Promise<DownloadRecord[]> {
  const db = await openDownloadDb();
  if (!db) return [];
  return new Promise((resolve) => {
    const tx = db.transaction(STORE_RECORDS, "readonly");
    const req = tx.objectStore(STORE_RECORDS).getAll();
    req.onsuccess = () => resolve(Array.isArray(req.result) ? (req.result as DownloadRecord[]) : []);
    req.onerror = () => resolve([]);
  });
}

async function idbPutChunk(entry: ChunkEntry): Promise<void> {
  const db = await openDownloadDb();
  if (!db) throw new Error("IndexedDB unavailable");
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_CHUNKS, "readwrite");
    tx.objectStore(STORE_CHUNKS).put(entry);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("Failed to store download chunk"));
  });
}

async function idbGetChunk(downloadId: string, index: number): Promise<Blob | null> {
  const db = await openDownloadDb();
  if (!db) return null;
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_CHUNKS, "readonly");
    const store = tx.objectStore(STORE_CHUNKS);
    const req = store.get(`${downloadId}:${index}`);
    req.onsuccess = () => {
      const entry = req.result as ChunkEntry | undefined;
      if (!entry?.data) {
        resolve(null);
        return;
      }
      if (typeof Blob !== "undefined" && entry.data instanceof Blob) {
        resolve(entry.data);
      } else if (entry.data instanceof ArrayBuffer) {
        resolve(new Blob([entry.data]));
      } else {
        resolve(null);
      }
    };
    req.onerror = () => reject(req.error ?? new Error("Failed to read download chunk"));
  });
}

async function idbListChunkKeysSorted(downloadId: string): Promise<string[]> {
  const db = await openDownloadDb();
  if (!db) return [];
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_CHUNKS, "readonly");
    const index = tx.objectStore(STORE_CHUNKS).index("byDownloadId");
    const req = index.getAllKeys(IDBKeyRange.only(downloadId));
    req.onsuccess = () => {
      const keys = (Array.isArray(req.result) ? req.result : [])
        .map((k) => String(k))
        .sort((a, b) => {
          const ai = Number(a.split(":").pop() ?? "0");
          const bi = Number(b.split(":").pop() ?? "0");
          return ai - bi;
        });
      resolve(keys);
    };
    req.onerror = () => reject(req.error ?? new Error("Failed to list download chunks"));
  });
}

async function idbGetChunkByKey(key: string): Promise<Blob | null> {
  const db = await openDownloadDb();
  if (!db) return null;
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_CHUNKS, "readonly");
    const req = tx.objectStore(STORE_CHUNKS).get(key);
    req.onsuccess = () => {
      const entry = req.result as ChunkEntry | undefined;
      if (!entry?.data) {
        resolve(null);
        return;
      }
      if (typeof Blob !== "undefined" && entry.data instanceof Blob) {
        resolve(entry.data);
      } else if (entry.data instanceof ArrayBuffer) {
        resolve(new Blob([entry.data]));
      } else {
        resolve(null);
      }
    };
    req.onerror = () => reject(req.error ?? new Error("Failed to read download chunk"));
  });
}

async function writeChunksToOpfs(
  rec: DownloadRecord,
  chunkKeys: string[],
): Promise<{ file: File; cleanup: () => Promise<void> } | null> {
  if (
    typeof navigator === "undefined" ||
    !navigator.storage ||
    typeof navigator.storage.getDirectory !== "function"
  ) {
    return null;
  }
  const safeTempName = `ms-dl-${rec.id.replace(/[^a-zA-Z0-9_-]/g, "_")}-${Date.now()}.tmp`;
  let root: FileSystemDirectoryHandle | null = null;
  try {
    root = await navigator.storage.getDirectory();
    const handle = await root.getFileHandle(safeTempName, { create: true });
    if (typeof handle.createWritable !== "function") {
      await root.removeEntry(safeTempName).catch(() => {});
      return null;
    }
    const writable = await handle.createWritable();
    try {
      for (const key of chunkKeys) {
        const chunkBlob = await idbGetChunkByKey(key);
        if (!chunkBlob) continue;
        await writable.write(chunkBlob);
      }
      await writable.close();
    } catch (writeErr) {
      await writable.abort().catch(() => {});
      await root.removeEntry(safeTempName).catch(() => {});
      throw writeErr;
    }
    const file = await handle.getFile();
    return {
      file: new File([file], rec.filename, { type: rec.contentType || "video/mp4" }),
      cleanup: async () => {
        if (root) {
          await root.removeEntry(safeTempName).catch(() => {});
        }
      },
    };
  } catch {
    if (root) {
      await root.removeEntry(safeTempName).catch(() => {});
    }
    return null;
  }
}

async function idbReadChunkBlobs(downloadId: string, chunkCount: number): Promise<Blob[]> {
  const keys = await idbListChunkKeysSorted(downloadId);
  if (keys.length > 0) {
    const blobs: Blob[] = [];
    for (const key of keys) {
      const b = await idbGetChunkByKey(key);
      if (b) blobs.push(b);
    }
    return blobs;
  }
  // Fallback for mocks/older stores without getAllKeys index support
  const blobs: Blob[] = [];
  for (let i = 0; i < chunkCount; i++) {
    const b = await idbGetChunk(downloadId, i);
    if (b) blobs.push(b);
  }
  return blobs;
}

async function idbDeleteChunks(downloadId: string): Promise<void> {
  const db = await openDownloadDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    const tx = db.transaction(STORE_CHUNKS, "readwrite");
    const store = tx.objectStore(STORE_CHUNKS);
    const index = store.index("byDownloadId");
    const cursorReq = index.openKeyCursor(IDBKeyRange.only(downloadId));
    cursorReq.onsuccess = () => {
      const cursor = cursorReq.result;
      if (cursor) {
        store.delete(cursor.primaryKey);
        cursor.continue();
      }
    };
    tx.oncomplete = () => resolve();
    tx.onerror = () => resolve();
  });
}

// ---------------------------------------------------------------------------
// Singleton Resumable Download Manager
// ---------------------------------------------------------------------------

type Listener = (records: DownloadRecord[]) => void;

type ActiveJobControl = {
  token: symbol;
  controller: AbortController;
  reason: "none" | "pause" | "cancel" | "offline";
  done: Promise<void>;
  resolveDone: () => void;
};

function getControlReason(control: ActiveJobControl): ActiveJobControl["reason"] {
  return control.reason;
}

class ResumableDownloadManager {
  private records = new Map<string, DownloadRecord>();
  private jobs = new Map<string, ActiveJobControl>();
  private retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private listeners = new Set<Listener>();
  private refreshFn: RefreshDownloadUrlFn | null = null;
  private initialized = false;
  private networkListenersBound = false;

  setRefreshUrlHandler(fn: RefreshDownloadUrlFn): void {
    this.refreshFn = fn;
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    this.ensureInitialized();
    listener(this.getSnapshot());
    return () => {
      this.listeners.delete(listener);
    };
  }

  getSnapshot(): DownloadRecord[] {
    return [...this.records.values()]
      .filter((r) => isVisibleInActiveDownloads(r.status))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  getRecord(id: string): DownloadRecord | undefined {
    return this.records.get(id);
  }

  private emit(): void {
    const snap = this.getSnapshot();
    for (const l of this.listeners) {
      try {
        l(snap);
      } catch {
        // Isolate subscriber errors
      }
    }
  }

  private ensureInitialized(): void {
    if (this.initialized || typeof window === "undefined") return;
    this.initialized = true;
    this.bindNetworkListeners();

    void idbGetAllRecords().then((saved) => {
      let changed = false;
      for (const rec of saved) {
        if (this.records.has(rec.id)) continue;
        // Any download that was in-flight when the page/app closed is recovered as paused (resumable),
        // NEVER silently marked failed or dropped!
        const recovered: DownloadRecord =
          rec.status === "downloading" || rec.status === "queued"
            ? {
                ...rec,
                status:
                  typeof navigator !== "undefined" && navigator.onLine === false
                    ? "waiting-network"
                    : "paused",
                lastError: "Paused when tab closed — tap Resume to continue from saved progress.",
              }
            : rec;
        this.records.set(recovered.id, recovered);
        changed = true;
      }
      if (changed) this.emit();
    });
  }

  private bindNetworkListeners(): void {
    if (this.networkListenersBound || typeof window === "undefined") return;
    this.networkListenersBound = true;

    window.addEventListener("offline", () => {
      for (const [id, job] of this.jobs.entries()) {
        job.reason = "offline";
        job.controller.abort();
        const rec = this.records.get(id);
        if (rec && rec.status === "downloading") {
          this.updateRecord(id, {
            status: "waiting-network",
            lastError: "Offline — paused automatically. Will resume when back online.",
          });
        }
      }
    });

    window.addEventListener("online", () => {
      for (const rec of this.records.values()) {
        if (rec.status === "waiting-network") {
          void this.resume(rec.id);
        }
      }
    });
  }

  private updateRecord(id: string, patch: Partial<DownloadRecord>, persist = true): DownloadRecord | null {
    const current = this.records.get(id);
    if (!current) return null;
    const next: DownloadRecord = {
      ...current,
      ...patch,
      updatedAt: Date.now(),
    };
    this.records.set(id, next);
    if (persist) {
      void idbPutRecord(next).catch(() => {});
    }
    this.emit();
    return next;
  }

  private clearRetryTimer(id: string): void {
    const t = this.retryTimers.get(id);
    if (t) {
      clearTimeout(t);
      this.retryTimers.delete(id);
    }
  }

  /**
   * Checks whether IndexedDB + browser storage quota can hold the file for resumable download.
   * For multi-GB files on low-quota mobile browsers, returns false so we cleanly hand off
   * to the browser's native download manager (which follows our 302 CDN redirect directly).
   */
  private async canBufferInBrowser(sizeBytes: number | null): Promise<boolean> {
    const db = await openDownloadDb();
    if (!db) return false;
    if (
      sizeBytes &&
      typeof navigator !== "undefined" &&
      navigator.storage &&
      typeof navigator.storage.estimate === "function"
    ) {
      try {
        const est = await navigator.storage.estimate();
        const quota = est.quota ?? 0;
        const usage = est.usage ?? 0;
        const available = Math.max(0, quota - usage);
        // Require at least file size + 80 MB headroom to avoid browser eviction mid-download
        if (quota > 0 && available < sizeBytes + 80 * 1024 * 1024) {
          return false;
        }
      } catch {
        // Proceed optimistically if estimate() is unsupported
      }
    }
    return true;
  }

  async startOrResume(params: {
    target: DownloadTargetRef;
    url: string;
    filename: string;
    sizeBytes: number | null;
    refreshUrl?: RefreshDownloadUrlFn | undefined;
  }): Promise<{ mode: "resumable" | "native"; record?: DownloadRecord }> {
    this.ensureInitialized();
    if (params.refreshUrl) {
      this.refreshFn = params.refreshUrl;
    }

    const id = buildDownloadId(params.target);
    const existing = this.records.get(id);

    // If an incomplete record already exists, resume from its saved byte offset!
    if (existing && existing.status !== "completed" && existing.status !== "cancelled") {
      this.updateRecord(id, {
        url: params.url,
        filename: params.filename,
        totalBytes: existing.totalBytes ?? params.sizeBytes,
        lastError: null,
        retryCount: 0,
      });
      void this.runJob(id);
      return { mode: "resumable", record: this.records.get(id)! };
    }

    // Check if IndexedDB has headroom; if not, use browser-native download directly via 302 CDN redirect
    const canBuffer = await this.canBufferInBrowser(params.sizeBytes);
    if (!canBuffer) {
      triggerBrowserSave(params.url, params.filename);
      return { mode: "native" };
    }

    // Fresh resumable download record
    await idbDeleteChunks(id);
    const now = Date.now();
    const record: DownloadRecord = {
      id,
      target: params.target,
      filename: params.filename,
      url: params.url,
      status: "downloading",
      downloadedBytes: 0,
      totalBytes: params.sizeBytes,
      etag: null,
      contentType: "video/mp4",
      chunkCount: 0,
      retryCount: 0,
      useProxyFallback: false,
      lastError: null,
      createdAt: now,
      updatedAt: now,
    };
    this.records.set(id, record);
    await idbPutRecord(record).catch(() => {});
    this.emit();

    void this.runJob(id);
    return { mode: "resumable", record };
  }

  pause(id: string): void {
    this.clearRetryTimer(id);
    const job = this.jobs.get(id);
    if (job) {
      job.reason = "pause";
      job.controller.abort();
    }
    const rec = this.records.get(id);
    if (rec && (rec.status === "downloading" || rec.status === "queued" || rec.status === "waiting-network")) {
      this.updateRecord(id, { status: "paused", lastError: null });
    }
  }

  async resume(id: string): Promise<void> {
    this.clearRetryTimer(id);
    const rec = this.records.get(id);
    if (!rec || rec.status === "completed") return;
    const prevJob = this.jobs.get(id);
    if (prevJob) {
      if (prevJob.reason === "none" && rec.status === "downloading") return;
      await prevJob.done;
    }
    const latest = this.records.get(id);
    if (!latest || latest.status === "completed" || latest.status === "cancelled") return;
    this.updateRecord(id, { status: "downloading", lastError: null, retryCount: 0 });
    void this.runJob(id);
  }

  async cancel(id: string): Promise<void> {
    this.clearRetryTimer(id);
    const job = this.jobs.get(id);
    if (job) {
      job.reason = "cancel";
      job.controller.abort();
      this.jobs.delete(id);
    }
    this.records.delete(id);
    await idbDeleteChunks(id);
    await idbDeleteRecord(id);
    this.emit();
  }

  async dismiss(id: string): Promise<void> {
    const rec = this.records.get(id);
    if (!rec) return;
    if (rec.status === "downloading") {
      await this.cancel(id);
      return;
    }
    this.clearRetryTimer(id);
    this.records.delete(id);
    await idbDeleteChunks(id);
    await idbDeleteRecord(id);
    this.emit();
  }

  private async runJob(id: string): Promise<void> {
    if (this.jobs.has(id)) return;
    const initial = this.records.get(id);
    if (!initial) return;

    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    const control: ActiveJobControl = {
      token: Symbol("download-job"),
      controller: new AbortController(),
      reason: "none",
      done,
      resolveDone,
    };
    this.jobs.set(id, control);
    this.clearRetryTimer(id);
    this.updateRecord(id, { status: "downloading", lastError: null });

    let refreshedAuthThisRun = false;

    try {
      while (true) {
        const rec = this.records.get(id);
        if (!rec || control.reason !== "none") return;

        // If we already know totalBytes and reached EOF, finalize immediately!
        if (rec.totalBytes !== null && rec.downloadedBytes >= rec.totalBytes && rec.chunkCount > 0) {
          await this.finalizeCompletedDownload(rec);
          return;
        }

        const startByte = rec.downloadedBytes;
        const endByte =
          rec.totalBytes !== null
            ? Math.min(rec.totalBytes - 1, startByte + DOWNLOAD_CHUNK_BYTES - 1)
            : startByte + DOWNLOAD_CHUNK_BYTES - 1;

        const requestUrl = rec.useProxyFallback ? appendProxyParam(rec.url) : rec.url;

        let res: Response;
        try {
          res = await fetch(requestUrl, {
            method: "GET",
            headers: {
              Range: `bytes=${startByte}-${endByte}`,
            },
            redirect: "follow",
            signal: control.controller.signal,
          });
        } catch (fetchErr) {
          // If cross-origin CDN Range failed on byte 0 while online, fall back once to same-origin `?proxy=1`
          const online = typeof navigator === "undefined" || navigator.onLine !== false;
          if (
            control.reason === "none" &&
            !rec.useProxyFallback &&
            startByte === 0 &&
            online &&
            fetchErr instanceof TypeError
          ) {
            this.updateRecord(id, { useProxyFallback: true });
            continue;
          }
          throw fetchErr;
        }

        // Handle 401/403/410 (expired ticket or signed CDN URL) by refreshing link and resuming at startByte
        if (res.status === 401 || res.status === 403 || res.status === 410) {
          await res.body?.cancel().catch(() => {});
          if (!refreshedAuthThisRun && this.refreshFn) {
            refreshedAuthThisRun = true;
            const refreshed = await this.refreshFn(rec.target).catch(
              (): RefreshDownloadUrlResult => ({ ok: false }),
            );
            if (refreshed.ok && refreshed.url) {
              this.updateRecord(id, {
                url: refreshed.url,
                ...(refreshed.filename ? { filename: refreshed.filename } : {}),
                ...(refreshed.sizeBytes ? { totalBytes: refreshed.sizeBytes } : {}),
              });
              continue;
            }
            if (!refreshed.ok && refreshed.reason === "premium-required") {
              this.updateRecord(id, {
                status: "failed",
                lastError: refreshed.message || "Active premium subscription required to resume.",
              });
              return;
            }
          }
          const cls = classifyDownloadError(null, { httpStatus: res.status });
          this.updateRecord(id, { status: "failed", lastError: cls.message });
          return;
        }

        // 416 Range Not Satisfiable: if we already have full bytes, complete cleanly!
        if (res.status === 416) {
          const crTotal = parseContentRangeTotal(res.headers.get("content-range"));
          await res.body?.cancel().catch(() => {});
          if (crTotal !== null && rec.downloadedBytes >= crTotal) {
            const doneRec = this.updateRecord(id, { totalBytes: crTotal }) ?? rec;
            await this.finalizeCompletedDownload(doneRec);
            return;
          }
          const cls = classifyDownloadError(null, { httpStatus: 416 });
          this.updateRecord(id, { status: "failed", lastError: cls.message });
          return;
        }

        if (!res.ok && res.status !== 206) {
          await res.body?.cancel().catch(() => {});
          const cls = classifyDownloadError(null, {
            httpStatus: res.status,
            isOnline: typeof navigator === "undefined" ? true : navigator.onLine,
          });
          if (cls.kind === "network-io") {
            this.handleNetworkPause(id, cls.offline, cls.message);
            return;
          }
          this.updateRecord(id, { status: "failed", lastError: cls.message });
          return;
        }

        const responseEtag = res.headers.get("etag");
        const responseCt = res.headers.get("content-type") || rec.contentType || "video/mp4";
        const contentRangeTotal = parseContentRangeTotal(res.headers.get("content-range"));
        const contentLength = Number(res.headers.get("content-length") ?? "0");

        // If server ignored Range and returned 200 OK while we already had partial bytes,
        // reset stored chunks so we never corrupt the file with duplicate bytes.
        let chunkIndex = rec.chunkCount;
        let baseBytes = rec.downloadedBytes;
        if (res.status === 200 && baseBytes > 0) {
          await idbDeleteChunks(id);
          chunkIndex = 0;
          baseBytes = 0;
          this.updateRecord(id, { downloadedBytes: 0, chunkCount: 0, etag: responseEtag });
        } else if (rec.etag && responseEtag && rec.etag !== responseEtag && baseBytes > 0) {
          // Upstream file changed on CDN; restart cleanly from byte 0
          await idbDeleteChunks(id);
          chunkIndex = 0;
          baseBytes = 0;
          this.updateRecord(id, { downloadedBytes: 0, chunkCount: 0, etag: responseEtag });
        }

        const totalBytes =
          contentRangeTotal ??
          (res.status === 200 && Number.isFinite(contentLength) && contentLength > 0
            ? contentLength
            : rec.totalBytes);

        // Stream body in bounded chunks so large 200 responses never blow up memory
        const reader = res.body?.getReader();
        let pendingParts: Uint8Array[] = [];
        let pendingBytes = 0;
        let receivedBytes = 0;
        let lastUiFlushAt = Date.now();

        const flushChunk = async () => {
          if (pendingBytes <= 0 || getControlReason(control) === "cancel") return;
          const chunkParts = pendingParts;
          pendingParts = [];
          const flushedSize = pendingBytes;
          pendingBytes = 0;
          const chunkPayload: ChunkStoredData =
            typeof Blob !== "undefined"
              ? new Blob(chunkParts as BlobPart[], { type: responseCt })
              : concatUint8Arrays(chunkParts, flushedSize);
          await idbPutChunk({
            key: `${id}:${chunkIndex}`,
            downloadId: id,
            index: chunkIndex,
            data: chunkPayload,
          });
          chunkIndex += 1;
          baseBytes += flushedSize;
        };

        if (reader) {
          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              if (value && value.byteLength > 0) {
                if (totalBytes === null && baseBytes + pendingBytes + value.byteLength > MAX_UNKNOWN_SIZE_BUFFER_BYTES) {
                  await reader.cancel().catch(() => {});
                  throw new Error("File size is unknown and exceeds the safe browser download limit. Use your browser's direct download instead.");
                }
                pendingParts.push(value);
                pendingBytes += value.byteLength;
                receivedBytes += value.byteLength;
                if (pendingBytes >= DOWNLOAD_CHUNK_BYTES) {
                  await flushChunk();
                }
                const now = Date.now();
                if (now - lastUiFlushAt >= 250) {
                  lastUiFlushAt = now;
                  if (this.jobs.get(id)?.token === control.token) {
                    this.updateRecord(
                      id,
                      {
                        downloadedBytes: baseBytes + pendingBytes,
                        chunkCount: chunkIndex,
                        totalBytes,
                        etag: responseEtag ?? rec.etag,
                        contentType: responseCt,
                      },
                      false,
                    );
                  }
                }
              }
            }
          } catch (streamErr) {
            if (pendingBytes > 0 && getControlReason(control) !== "cancel") {
              await flushChunk().catch(() => {});
              if (this.jobs.get(id)?.token === control.token) {
                this.updateRecord(id, {
                  downloadedBytes: baseBytes,
                  chunkCount: chunkIndex,
                  totalBytes,
                  etag: responseEtag ?? rec.etag,
                  contentType: responseCt,
                });
              }
            }
            throw streamErr;
          }
        } else {
          const buf = await res.arrayBuffer();
          if (buf.byteLength > 0) {
            if (totalBytes === null && baseBytes + buf.byteLength > MAX_UNKNOWN_SIZE_BUFFER_BYTES) {
              throw new Error("File size is unknown and exceeds the safe browser download limit. Use your browser's direct download instead.");
            }
            pendingParts.push(new Uint8Array(buf));
            pendingBytes = buf.byteLength;
            receivedBytes = buf.byteLength;
          }
        }

        if (pendingBytes > 0) {
          await flushChunk();
        }

        if (this.jobs.get(id)?.token !== control.token || control.reason !== "none") {
          return;
        }

        const updated = this.updateRecord(id, {
          downloadedBytes: baseBytes,
          chunkCount: chunkIndex,
          totalBytes,
          etag: responseEtag ?? rec.etag,
          contentType: responseCt,
          retryCount: 0,
        });

        // Never treat an empty first response as a completed file
        if (baseBytes === 0 && receivedBytes === 0) {
          throw new Error("Server returned an empty file.");
        }

        // When totalBytes is known, complete ONLY when that many bytes are stored.
        // If totalBytes is known and we got a short/empty chunk before totalBytes, treat as interrupted and retry.
        const expectedSpan = endByte - startByte + 1;
        if (totalBytes !== null) {
          if (baseBytes >= totalBytes) {
            if (updated) await this.finalizeCompletedDownload(updated);
            return;
          }
          if (receivedBytes === 0 || (res.status === 200 && baseBytes < totalBytes)) {
            throw new Error("Download ended before the expected file size was received.");
          }
          continue;
        }

        const reachedEnd =
          res.status === 200 ||
          receivedBytes === 0 ||
          receivedBytes < expectedSpan;

        if (reachedEnd && updated) {
          await this.finalizeCompletedDownload(updated);
          return;
        }
      }
    } catch (err) {
      if (this.jobs.get(id)?.token !== control.token) {
        return;
      }
      const cls = classifyDownloadError(err, {
        userCancelled: control.reason === "cancel",
        userPaused: control.reason === "pause",
        isOnline:
          control.reason === "offline"
            ? false
            : typeof navigator === "undefined"
              ? true
              : navigator.onLine,
      });

      if (cls.kind === "cancelled") {
        return;
      }
      if (cls.kind === "paused") {
        this.updateRecord(id, { status: "paused", lastError: null });
        return;
      }
      if (cls.kind === "network-io") {
        this.handleNetworkPause(id, cls.offline, cls.message);
        return;
      }
      if (cls.kind === "storage-quota") {
        const rec = this.records.get(id);
        this.updateRecord(id, {
          status: "failed",
          lastError: `${cls.message} Falling back to direct browser download.`,
        });
        await idbDeleteChunks(id);
        if (rec) triggerBrowserSave(rec.url, rec.filename);
        return;
      }
      this.updateRecord(id, { status: "failed", lastError: cls.message });
    } finally {
      if (this.jobs.get(id)?.token === control.token) {
        this.jobs.delete(id);
      }
      control.resolveDone();
    }
  }

  private handleNetworkPause(id: string, offline: boolean, message: string): void {
    const rec = this.records.get(id);
    if (!rec) return;

    if (offline) {
      this.updateRecord(id, {
        status: "waiting-network",
        lastError: message,
      });
      return;
    }

    // Transient network drop while online: mark paused (never failed!) and schedule bounded auto-retry
    const nextRetry = rec.retryCount + 1;
    if (nextRetry <= MAX_AUTO_RETRIES) {
      const delayMs = AUTO_RETRY_BACKOFFS_MS[nextRetry - 1] ?? 10_000;
      this.updateRecord(id, {
        status: "waiting-network",
        retryCount: nextRetry,
        lastError: `Connection interrupted — retrying automatically in ${Math.round(delayMs / 1000)}s…`,
      });
      this.clearRetryTimer(id);
      const timer = setTimeout(() => {
        this.retryTimers.delete(id);
        const latest = this.records.get(id);
        if (latest && latest.status === "waiting-network") {
          void this.runJob(id);
        }
      }, delayMs);
      this.retryTimers.set(id, timer);
    } else {
      this.updateRecord(id, {
        status: "paused",
        lastError: "Connection dropped — progress saved. Tap Resume when ready.",
      });
    }
  }

  private async finalizeCompletedDownload(rec: DownloadRecord): Promise<void> {
    if (rec.downloadedBytes <= 0) {
      this.updateRecord(rec.id, {
        status: "failed",
        lastError: "Download returned an empty file.",
      });
      await idbDeleteChunks(rec.id);
      return;
    }
    if (rec.totalBytes !== null && rec.downloadedBytes < rec.totalBytes) {
      this.updateRecord(rec.id, {
        status: "paused",
        lastError: "Download is incomplete — tap Resume to finish.",
      });
      return;
    }

    const chunkKeys = await idbListChunkKeysSorted(rec.id);
    if (chunkKeys.length === 0 && rec.chunkCount <= 0) {
      this.updateRecord(rec.id, {
        status: "failed",
        lastError: "Download data was lost before saving. Please retry.",
      });
      return;
    }

    // 1. Preferred path: stream chunks one-by-one straight to disk via Origin Private File System (OPFS)
    let savedToDisk = false;
    let opfsCleanup: (() => Promise<void>) | null = null;
    if (chunkKeys.length > 0 && typeof URL !== "undefined") {
      const opfsFile = await writeChunksToOpfs(rec, chunkKeys);
      if (opfsFile) {
        const objectUrl = URL.createObjectURL(opfsFile.file);
        triggerBrowserSave(objectUrl, rec.filename);
        opfsCleanup = opfsFile.cleanup;
        savedToDisk = true;
        setTimeout(() => {
          try {
            URL.revokeObjectURL(objectUrl);
          } catch {
            // Ignore revoke error
          }
          if (opfsCleanup) void opfsCleanup();
        }, 60_000);
      }
    }

    // 2. Fallback path: assemble directly from stored chunk Blobs (without reading ArrayBuffers into RAM)
    if (!savedToDisk) {
      const maxFallbackBytes = getMaxBlobFallbackBytes();
      if (rec.downloadedBytes > maxFallbackBytes) {
        await idbDeleteChunks(rec.id);
        this.updateRecord(rec.id, {
          status: "failed",
          lastError:
            "This file is too large to assemble safely on this device without disk streaming. Please use direct browser download instead.",
        });
        return;
      }

      const chunkBlobs = await idbReadChunkBlobs(rec.id, rec.chunkCount);
      if (chunkBlobs.length === 0) {
        this.updateRecord(rec.id, {
          status: "failed",
          lastError: "Download data was lost before saving. Please retry.",
        });
        return;
      }

      if (typeof Blob !== "undefined" && typeof URL !== "undefined") {
        const blob = new Blob(chunkBlobs, { type: rec.contentType || "video/mp4" });
        const objectUrl = URL.createObjectURL(blob);
        triggerBrowserSave(objectUrl, rec.filename);
        setTimeout(() => {
          try {
            URL.revokeObjectURL(objectUrl);
          } catch {
            // Ignore revoke error
          }
        }, 60_000);
      }
    }

    // Free temporary IndexedDB chunk storage once file is handed off to save
    await idbDeleteChunks(rec.id);
    this.updateRecord(rec.id, {
      status: "completed",
      totalBytes: rec.totalBytes ?? rec.downloadedBytes,
      lastError: null,
    });
  }
}

function concatUint8Arrays(parts: Uint8Array[], totalBytes: number): ArrayBuffer {
  const out = new Uint8Array(totalBytes);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out.buffer;
}

export const downloadManager = new ResumableDownloadManager();
