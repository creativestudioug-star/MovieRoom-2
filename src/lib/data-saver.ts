import { useSyncExternalStore } from "react";

export type DataSaverMode = "auto" | "on" | "off";

const STORAGE_KEY = "ms:data-saver";

type NetworkConnLike = {
  saveData?: boolean;
  effectiveType?: string;
  addEventListener?: (type: string, listener: () => void) => void;
  removeEventListener?: (type: string, listener: () => void) => void;
};

type Snapshot = {
  mode: DataSaverMode;
  active: boolean;
};

const SERVER_SNAPSHOT: Snapshot = { mode: "auto", active: false };

const listeners = new Set<() => void>();
let cachedSnapshot: Snapshot | null = null;
let connectionBound = false;
let storageBound = false;

function getNetworkConnection(): NetworkConnLike | null {
  if (typeof navigator === "undefined") return null;
  const conn = (navigator as Navigator & { connection?: NetworkConnLike }).connection;
  return conn ?? null;
}

export function isLowBandwidthNetwork(): boolean {
  const conn = getNetworkConnection();
  if (!conn) return false;
  const eff = (conn.effectiveType ?? "").toLowerCase();
  return Boolean(conn.saveData || eff === "slow-2g" || eff === "2g");
}

export function readDataSaverMode(): DataSaverMode {
  if (typeof window === "undefined") return "auto";
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (raw === "on" || raw === "off" || raw === "auto") return raw;
  } catch {
    // ignore storage errors
  }
  return "auto";
}

function computeClientSnapshot(): Snapshot {
  const mode = readDataSaverMode();
  const active = mode === "on" ? true : mode === "off" ? false : isLowBandwidthNetwork();
  if (
    cachedSnapshot &&
    cachedSnapshot.mode === mode &&
    cachedSnapshot.active === active
  ) {
    return cachedSnapshot;
  }
  cachedSnapshot = { mode, active };
  return cachedSnapshot;
}

function emitChange(): void {
  cachedSnapshot = null;
  const next = computeClientSnapshot();
  for (const listener of listeners) {
    listener();
  }
  void next;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (typeof window !== "undefined") {
    if (!connectionBound) {
      const conn = getNetworkConnection();
      if (conn?.addEventListener) {
        connectionBound = true;
        conn.addEventListener("change", emitChange);
      }
    }
    if (!storageBound) {
      storageBound = true;
      window.addEventListener("storage", (e) => {
        if (e.key === STORAGE_KEY) emitChange();
      });
    }
  }
  return () => {
    listeners.delete(listener);
  };
}

export function setDataSaverMode(mode: DataSaverMode): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(STORAGE_KEY, mode);
  } catch {
    // ignore storage errors
  }
  emitChange();
}

export function cycleDataSaverMode(): DataSaverMode {
  const current = readDataSaverMode();
  const next: DataSaverMode = current === "auto" ? "on" : current === "on" ? "off" : "auto";
  setDataSaverMode(next);
  return next;
}

export function isDataSaverActiveNow(): boolean {
  if (typeof window === "undefined") return false;
  return computeClientSnapshot().active;
}

export function useDataSaver(): {
  mode: DataSaverMode;
  active: boolean;
  setMode: (mode: DataSaverMode) => void;
  cycleMode: () => DataSaverMode;
} {
  const snap = useSyncExternalStore(
    subscribe,
    computeClientSnapshot,
    () => SERVER_SNAPSHOT,
  );
  return {
    mode: snap.mode,
    active: snap.active,
    setMode: setDataSaverMode,
    cycleMode: cycleDataSaverMode,
  };
}
