import { useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { CheckCircle2, Download, FileSpreadsheet, Loader2, Upload, XCircle } from "lucide-react";
import { readSheet } from "read-excel-file/browser";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { parseCsv, parseRows, TEMPLATE_HEADERS, type ImportRow } from "@/lib/bulk-import";
import { bunnyFetchFromUrl, createBunnyUpload } from "@/lib/bunny.functions";
import { uploadToBunny } from "@/lib/bunny-upload";
import { invalidateCatalogClientAndServer } from "@/lib/catalog";
import { slugify } from "@/lib/admin-upload";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";

type Named = { id: string; name: string; slug: string };
type State = { status: "waiting" | "working" | "done" | "failed" | "skipped"; note?: string; pct?: number };

export function BulkImport({ genres, categories }: { genres: Named[]; categories: Named[] }) {
  const qc = useQueryClient();
  const createUpload = useServerFn(createBunnyUpload);
  const fetchUrl = useServerFn(bunnyFetchFromUrl);
  const [open, setOpen] = useState(false);
  const [rows, setRows] = useState<ImportRow[]>([]);
  const [files, setFiles] = useState<File[]>([]);
  const [state, setState] = useState<Record<number, State>>({});
  const [running, setRunning] = useState(false);
  const sheetRef = useRef<HTMLInputElement>(null);
  const filesRef = useRef<HTMLInputElement>(null);

  const set = (line: number, s: State) => setState((p) => ({ ...p, [line]: s }));
  const fileFor = (r: ImportRow) => files.find((f) => f.name.toLowerCase() === r.video_file.toLowerCase());
  const missingFile = (r: ImportRow) => !r.video_url && !!r.video_file && !fileFor(r);
  const match = (names: string[], pool: Named[]) =>
    names.map((n) => pool.find((p) => p.name.toLowerCase() === n.toLowerCase() || p.slug === slugify(n))?.id).filter(Boolean) as string[];

  async function readSheet(f: File) {
    try {
      const table = /\.csv$/i.test(f.name) ? parseCsv(await f.text()) : (((await readSheet(f)) as unknown as unknown[][]));
      const parsed = parseRows(table);
      if (!parsed.length) { toast.error("No movies found. The first row must be the column names."); return; }
      setRows(parsed); setState({});
    } catch (e) { console.error(e); toast.error("Couldn't read that spreadsheet. Use .xlsx or .csv."); }
  }

  function template() {
    const csv = TEMPLATE_HEADERS.join(",") + "\n" +
      '"My Film","A short summary",2025,95,PG-13,7.5,"Jane Doe","Actor One, Actor Two","Action, Drama",African,,,,https://example.com/my-film.mp4,\n' +
      '"Another Film","",2024,100,PG,7,,,Comedy,,,,,,another-film.mp4\n';
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
    a.download = "moviestream-import-template.csv"; a.click();
  }

  async function importOne(r: ImportRow) {
    const slug = slugify(r.title);
    const { data: dup } = await supabase.from("movies").select("id").eq("slug", slug).maybeSingle();
    if (dup) return set(r.line, { status: "skipped", note: "Already in your library" });

    set(r.line, { status: "working", note: "Sending video to Bunny…", pct: 0 });
    let videoId: string;
    let libraryId: string | undefined;
    if (r.video_url) {
      const fetched = await fetchUrl({ data: { title: r.title, url: r.video_url } });
      videoId = fetched.videoId;
      libraryId = fetched.libraryId;
    } else {
      const auth = await createUpload({ data: { title: r.title } });
      await uploadToBunny(fileFor(r)!, auth, (pct) => set(r.line, { status: "working", note: "Uploading video…", pct }));
      videoId = auth.videoId;
      libraryId = auth.libraryId;
    }

    set(r.line, { status: "working", note: "Saving movie…" });
    const { data: movie, error } = await supabase.from("movies").insert({
      title: r.title, slug, description: r.description, release_year: r.release_year, duration_minutes: r.duration_minutes || 90,
      age_rating: r.age_rating, rating: r.rating, director: r.director, cast_members: r.cast, poster_url: r.poster_url,
      backdrop_url: r.backdrop_url || r.poster_url, trailer_url: r.trailer_url, qualities: ["480p", "720p"], published: true, is_featured: false,
    }).select("id").single();
    if (error) throw error;
    const g = match(r.genres, genres), c = match(r.categories, categories);
    if (g.length) await supabase.from("movie_genres").insert(g.map((genre_id) => ({ movie_id: movie.id, genre_id })));
    if (c.length) await supabase.from("movie_categories").insert(c.map((category_id) => ({ movie_id: movie.id, category_id })));
    const canonicalEmbedUrl = libraryId
      ? `https://player.mediadelivery.net/embed/${libraryId}/${videoId}`
      : null;
    const { error: e2 } = await supabase.from("media_sources").insert({
      movie_id: movie.id,
      bunny_video_id: videoId,
      video_url: canonicalEmbedUrl,
      bunny_status: "processing",
    });
    if (e2) throw e2;
    set(r.line, { status: "done", note: "Added — Bunny is processing the video" });
  }

  async function run() {
    setRunning(true);
    let ok = 0;
    for (const r of rows) {
      if (r.error || missingFile(r)) { set(r.line, { status: "skipped", note: r.error ?? `File "${r.video_file}" not selected` }); continue; }
      try { await importOne(r); ok++; }
      catch (e) {
        console.error(e);
        const raw = e instanceof Error ? e.message : "Import failed";
        const note = /row-level security|permission denied|42501/i.test(raw)
          ? "Bulk import requires an active Admin 2FA session. Enable or verify your authenticator app in the Admin sidebar, then retry."
          : raw;
        set(r.line, { status: "failed", note });
      }
    }
    setRunning(false);
    if (ok > 0) void invalidateCatalogClientAndServer(qc);
    toast.success(`${ok} movie${ok === 1 ? "" : "s"} imported`);
  }

  const ready = rows.filter((r) => !r.error && !missingFile(r)).length;

  return (
    <>
      <Button variant="outline" onClick={() => setOpen(true)}><FileSpreadsheet /> Bulk import</Button>
      <Dialog open={open} onOpenChange={(o) => !running && setOpen(o)}>
        <DialogContent className="max-h-[90vh] max-w-3xl overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="font-display text-3xl">Bulk import movies</DialogTitle>
            <DialogDescription>
              Upload a spreadsheet of titles you own. Each row's video goes to your Bunny Stream library — either from a
              link (<b>video_url</b>) or a file from your computer (<b>video_file</b>, matched by file name).
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-wrap gap-2">
            <Button variant="ghost" size="sm" onClick={template}><Download /> Download template</Button>
            <Button size="sm" variant="secondary" disabled={running} onClick={() => sheetRef.current?.click()}><FileSpreadsheet /> Choose spreadsheet</Button>
            <Button size="sm" variant="secondary" disabled={running} onClick={() => filesRef.current?.click()}><Upload /> Choose video files{files.length ? ` (${files.length})` : ""}</Button>
            <input ref={sheetRef} type="file" accept=".xlsx,.csv" hidden onChange={(e) => { const f = e.target.files?.[0]; if (f) readSheet(f); e.target.value = ""; }} />
            <input ref={filesRef} type="file" accept="video/*" multiple hidden onChange={(e) => setFiles([...(e.target.files ?? [])])} />
          </div>
          {rows.length > 0 && (
            <div className="space-y-2">
              {rows.map((r) => {
                const s = state[r.line]; const problem = r.error ?? (missingFile(r) ? `Select the file "${r.video_file}"` : null);
                return (
                  <div key={r.line} className="rounded-lg border border-border bg-surface p-3 text-sm">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                      {s?.status === "done" ? <CheckCircle2 className="size-4 shrink-0 text-primary" /> : s?.status === "failed" ? <XCircle className="size-4 shrink-0 text-destructive" /> : s?.status === "working" ? <Loader2 className="size-4 shrink-0 animate-spin" /> : null}
                      <span className="min-w-0 truncate font-medium">{r.title || `Row ${r.line}`}</span>
                      <span className="ml-auto max-w-full truncate text-xs text-muted-foreground">{r.video_url ? "From link" : r.video_file || ""}</span>
                    </div>
                    {(s?.note || problem) && <p className={`mt-1 text-xs ${s?.status === "failed" || (!s && problem) ? "text-destructive" : "text-muted-foreground"}`}>{s?.note ?? problem}</p>}
                    {s?.status === "working" && s.pct !== undefined && <Progress value={s.pct} className="mt-2 h-1.5" />}
                  </div>
                );
              })}
              <Button variant="hero" className="w-full" disabled={running || ready === 0} onClick={run}>
                {running ? <><Loader2 className="animate-spin" /> Importing…</> : `Import ${ready} movie${ready === 1 ? "" : "s"}`}
              </Button>
            </div>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
