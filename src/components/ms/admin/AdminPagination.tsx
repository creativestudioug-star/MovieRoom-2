import { memo } from "react";
import { ChevronLeft, ChevronRight, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";

export type AdminPaginationProps = {
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
  isFetching?: boolean;
  onPageChange: (nextPage: number) => void;
  onPageSizeChange?: (nextPageSize: number) => void;
  pageSizeOptions?: number[];
  itemLabel?: string;
};

export const AdminPagination = memo(function AdminPagination({
  page,
  pageSize,
  total,
  totalPages,
  isFetching = false,
  onPageChange,
  onPageSizeChange,
  pageSizeOptions = [15, 25, 50, 100],
  itemLabel = "records",
}: AdminPaginationProps) {
  const safeTotal = Math.max(0, total);
  const safeTotalPages = Math.max(1, totalPages);
  const start = safeTotal === 0 ? 0 : (page - 1) * pageSize + 1;
  const end = Math.min(safeTotal, page * pageSize);

  return (
    <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border bg-surface/60 px-4 py-3 text-xs text-muted-foreground">
      <div className="flex items-center gap-2">
        <span>
          Showing{" "}
          <span className="font-medium text-foreground">
            {start.toLocaleString("en-US")}–{end.toLocaleString("en-US")}
          </span>{" "}
          of <span className="font-medium text-foreground">{safeTotal.toLocaleString("en-US")}</span>{" "}
          {itemLabel}
        </span>
        {isFetching && (
          <span className="inline-flex items-center gap-1 text-primary">
            <Loader2 className="size-3 animate-spin" />
            Updating…
          </span>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        {onPageSizeChange && (
          <label className="inline-flex items-center gap-1.5">
            <span className="text-[11px] uppercase tracking-wider">Rows:</span>
            <select
              aria-label="Rows per page"
              value={pageSize}
              onChange={(e) => onPageSizeChange(Number(e.target.value))}
              className="h-8 rounded-md border border-border bg-background px-2 text-xs text-foreground"
            >
              {pageSizeOptions.map((opt) => (
                <option key={opt} value={opt}>
                  {opt}
                </option>
              ))}
            </select>
          </label>
        )}

        <div className="flex items-center gap-1">
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-8 px-2"
            disabled={page <= 1}
            onClick={() => onPageChange(Math.max(1, page - 1))}
          >
            <ChevronLeft className="size-3.5" />
            Prev
          </Button>
          <span className="px-2 font-mono text-xs text-foreground">
            {page} / {safeTotalPages}
          </span>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-8 px-2"
            disabled={page >= safeTotalPages}
            onClick={() => onPageChange(Math.min(safeTotalPages, page + 1))}
          >
            Next
            <ChevronRight className="size-3.5" />
          </Button>
        </div>
      </div>
    </div>
  );
});
