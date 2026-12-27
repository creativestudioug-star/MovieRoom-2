import { useEffect, useMemo, useState } from "react";
import { useServerFn } from "@tanstack/react-start";
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Download,
  Pause,
  Play,
  RotateCcw,
  WifiOff,
  X,
} from "lucide-react";
import {
  downloadManager,
  type DownloadRecord,
  type DownloadTargetRef,
  type RefreshDownloadUrlResult,
} from "@/lib/download-manager";
import { getDownload } from "@/lib/stream.functions";
import { cn } from "@/lib/utils";

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 MB";
  if (bytes >= 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function computePercent(rec: DownloadRecord): number | null {
  if (!rec.totalBytes || rec.totalBytes <= 0) return null;
  return Math.min(100, Math.max(0, Math.round((rec.downloadedBytes / rec.totalBytes) * 100)));
}

export function ActiveDownloadsTray() {
  const fetchDl = useServerFn(getDownload);
  const [records, setRecords] = useState<DownloadRecord[]>([]);
  const [collapsed, setCollapsed] = useState(false);

  useEffect(() => {
    downloadManager.setRefreshUrlHandler(
      async (target: DownloadTargetRef): Promise<RefreshDownloadUrlResult> => {
        try {
          const payload =
            target.kind === "movie"
              ? { movieId: target.movieId }
              : { episodeId: target.episodeId };
          const r = await fetchDl({ data: payload });
          if (r.ok) {
            return {
              ok: true,
              url: r.url,
              filename: r.filename,
              sizeBytes: r.sizeBytes,
            };
          }
          return {
            ok: false,
            reason: r.reason,
            ...("message" in r && r.message ? { message: r.message } : {}),
          };
        } catch {
          return { ok: false, reason: "network" };
        }
      },
    );

    return downloadManager.subscribe((next) => {
      setRecords(next);
    });
  }, [fetchDl]);

  const summary = useMemo(() => {
    let active = 0;
    let paused = 0;
    let waiting = 0;
    for (const r of records) {
      if (r.status === "downloading" || r.status === "queued") active++;
      else if (r.status === "waiting-network") waiting++;
      else if (r.status === "paused") paused++;
    }
    return { active, paused, waiting };
  }, [records]);

  if (records.length === 0) return null;

  const headerText =
    summary.active > 0
      ? `Downloading (${summary.active})`
      : summary.waiting > 0
        ? `Waiting for network (${summary.waiting})`
        : summary.paused > 0
          ? `Paused downloads (${summary.paused})`
          : `Downloads (${records.length})`;

  return (
    <aside
      aria-label="Active downloads"
      className="fixed right-4 bottom-20 z-50 w-[min(23rem,calc(100vw-2rem))] overflow-hidden rounded-2xl border border-border/80 bg-surface/95 text-foreground shadow-2xl backdrop-blur-xl md:bottom-4"
    >
      <button
        type="button"
        onClick={() => setCollapsed((v) => !v)}
        className="flex w-full items-center justify-between gap-3 border-b border-border/60 bg-surface-2/60 px-4 py-3 text-left transition-colors hover:bg-surface-2"
      >
        <div className="flex min-w-0 items-center gap-2.5">
          {summary.waiting > 0 && summary.active === 0 ? (
            <WifiOff className="size-4 shrink-0 text-warning" />
          ) : (
            <Download className="size-4 shrink-0 text-primary" />
          )}
          <span className="truncate text-sm font-semibold">{headerText}</span>
        </div>
        <span className="text-muted-foreground">
          {collapsed ? <ChevronUp className="size-4" /> : <ChevronDown className="size-4" />}
        </span>
      </button>

      {!collapsed && (
        <div className="max-h-72 divide-y divide-border/50 overflow-y-auto">
          {records.map((rec) => {
            const pct = computePercent(rec);
            const progressWidth =
              rec.status === "completed" ? 100 : pct !== null ? pct : rec.downloadedBytes > 0 ? 12 : 4;

            return (
              <div key={rec.id} className="space-y-2 px-4 py-3">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-xs font-medium text-foreground" title={rec.filename}>
                      {rec.filename}
                    </p>
                    <p className="mt-0.5 text-[11px] text-muted-foreground">
                      {rec.totalBytes
                        ? `${formatBytes(rec.downloadedBytes)} / ${formatBytes(rec.totalBytes)}${pct !== null ? ` · ${pct}%` : ""}`
                        : `${formatBytes(rec.downloadedBytes)} downloaded`}
                    </p>
                  </div>

                  <div className="flex shrink-0 items-center gap-1">
                    {rec.status === "downloading" || rec.status === "queued" ? (
                      <button
                        type="button"
                        onClick={() => downloadManager.pause(rec.id)}
                        title="Pause download"
                        aria-label={`Pause ${rec.filename}`}
                        className="inline-flex size-7 items-center justify-center rounded-lg border border-border/70 bg-surface-2 text-foreground transition-colors hover:bg-muted"
                      >
                        <Pause className="size-3.5" />
                      </button>
                    ) : rec.status === "paused" || rec.status === "waiting-network" ? (
                      <button
                        type="button"
                        onClick={() => void downloadManager.resume(rec.id)}
                        title="Resume from saved progress"
                        aria-label={`Resume ${rec.filename}`}
                        className="inline-flex h-7 items-center gap-1 rounded-lg bg-primary px-2.5 text-[11px] font-semibold text-primary-foreground transition-opacity hover:opacity-90"
                      >
                        <Play className="size-3 fill-current" />
                        Resume
                      </button>
                    ) : rec.status === "failed" ? (
                      <button
                        type="button"
                        onClick={() => void downloadManager.resume(rec.id)}
                        title="Retry from saved progress"
                        aria-label={`Retry ${rec.filename}`}
                        className="inline-flex h-7 items-center gap-1 rounded-lg bg-primary px-2.5 text-[11px] font-semibold text-primary-foreground transition-opacity hover:opacity-90"
                      >
                        <RotateCcw className="size-3" />
                        Retry
                      </button>
                    ) : null}

                    <button
                      type="button"
                      onClick={() =>
                        rec.status === "completed" || rec.status === "failed"
                          ? void downloadManager.dismiss(rec.id)
                          : void downloadManager.cancel(rec.id)
                      }
                      title={rec.status === "completed" ? "Dismiss" : "Cancel download"}
                      aria-label={
                        rec.status === "completed"
                          ? `Dismiss ${rec.filename}`
                          : `Cancel ${rec.filename}`
                      }
                      className="inline-flex size-7 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                    >
                      <X className="size-3.5" />
                    </button>
                  </div>
                </div>

                {/* Progress bar */}
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                  <div
                    className={cn(
                      "h-full rounded-full transition-[width] duration-300",
                      rec.status === "completed"
                        ? "bg-success"
                        : rec.status === "failed"
                          ? "bg-destructive"
                          : rec.status === "waiting-network" || rec.status === "paused"
                            ? "bg-warning"
                            : "bg-primary",
                    )}
                    style={{ width: `${progressWidth}%` }}
                  />
                </div>

                {/* Status detail */}
                <div className="flex items-center gap-1.5 text-[11px]">
                  {rec.status === "waiting-network" && (
                    <>
                      <WifiOff className="size-3 shrink-0 text-warning" />
                      <span className="truncate text-warning">
                        {rec.lastError || "Connection dropped — paused, waiting to resume."}
                      </span>
                    </>
                  )}
                  {rec.status === "paused" && (
                    <span className="truncate text-warning">
                      {rec.lastError || "Paused — progress saved. Tap Resume to continue."}
                    </span>
                  )}
                  {rec.status === "completed" && (
                    <>
                      <CheckCircle2 className="size-3 shrink-0 text-success" />
                      <span className="text-success">Saved to device</span>
                    </>
                  )}
                  {rec.status === "failed" && (
                    <>
                      <AlertCircle className="size-3 shrink-0 text-destructive" />
                      <span className="truncate text-destructive">
                        {rec.lastError || "Download interrupted."}
                      </span>
                    </>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </aside>
  );
}
