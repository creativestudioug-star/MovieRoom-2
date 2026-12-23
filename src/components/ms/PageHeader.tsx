import { useRouter } from "@tanstack/react-router";
import { ArrowLeft } from "lucide-react";
import type { MouseEvent, ReactNode } from "react";
import {
  hasInternalPreviousLocation,
  markPendingScrollRestore,
  peekPreviousBrowseLocation,
  performSingleClickBack,
  popPreviousBrowseLocation,
} from "@/lib/nav-history";
import { cn } from "@/lib/utils";

export function PageBackButton({
  fallbackTo = "/",
  className,
  label = "Go back",
}: {
  fallbackTo?: string;
  className?: string;
  label?: string;
}) {
  const router = useRouter();

  function handleBack(e: MouseEvent<HTMLButtonElement>) {
    e.stopPropagation();
    const loc = router.state?.location;
    const currentHref = loc
      ? `${loc.pathname}${loc.searchStr ?? ""}`
      : typeof window !== "undefined"
        ? `${window.location.pathname}${window.location.search}`
        : "/";

    if (
      typeof window !== "undefined" &&
      window.history.length > 1 &&
      hasInternalPreviousLocation(currentHref)
    ) {
      const expectedPrev = peekPreviousBrowseLocation(currentHref, fallbackTo);
      markPendingScrollRestore(expectedPrev);
      performSingleClickBack(expectedPrev, (target) => {
        void Promise.resolve(router.navigate({ href: target, replace: true })).catch(() => {
          window.location.assign(target);
        });
      });
      return;
    }

    const target = popPreviousBrowseLocation(currentHref, fallbackTo);
    void Promise.resolve(router.navigate({ href: target, replace: true })).catch(() => {
      if (typeof window !== "undefined") {
        window.location.assign(target);
      }
    });
  }

  return (
    <button
      type="button"
      onClick={handleBack}
      aria-label={label}
      title={label}
      className={cn(
        "inline-flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-lg border border-border bg-surface/90 text-foreground transition hover:border-primary/60 hover:bg-accent hover:text-primary active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary sm:size-11",
        className,
      )}
    >
      <ArrowLeft className="size-4 sm:size-5" />
    </button>
  );
}

export function PageHeader({
  title,
  subtitle,
  children,
  showBack = true,
  backFallbackTo = "/",
}: {
  title: string;
  subtitle?: string;
  children?: ReactNode;
  showBack?: boolean;
  backFallbackTo?: string;
}) {
  return (
    <div className="mx-auto max-w-[1600px] px-4 pb-5 pt-22 sm:pb-6 sm:pt-24 md:px-8 md:pt-28">
      <div className="flex items-center gap-2.5 sm:gap-3.5">
        {showBack && <PageBackButton fallbackTo={backFallbackTo} />}
        <h1 className="min-w-0 break-words text-4xl leading-none sm:text-5xl md:text-6xl">{title}</h1>
      </div>
      {subtitle && <p className="mt-2 max-w-2xl text-sm text-muted-foreground sm:text-base">{subtitle}</p>}
      {children}
    </div>
  );
}

export function Spinner() {
  return (
    <div className="flex justify-center py-20" role="status" aria-label="Loading">
      <div className="size-10 animate-spin rounded-full border-4 border-muted border-t-primary" />
    </div>
  );
}
