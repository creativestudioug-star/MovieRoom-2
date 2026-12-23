import { useCallback, type MouseEvent } from "react";
import { useRouter } from "@tanstack/react-router";
import { ArrowLeft } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  hasInternalPreviousLocation,
  markPendingScrollRestore,
  peekPreviousBrowseLocation,
  performSingleClickBack,
  popPreviousBrowseLocation,
} from "@/lib/nav-history";
import { cn } from "@/lib/utils";

interface BackButtonProps {
  fallbackTo?:
    | "/"
    | "/movies"
    | "/series"
    | "/originals"
    | "/nollywood"
    | "/sports"
    | "/categories"
    | "/search"
    | "/plans"
    | "/account";
  label?: string;
  className?: string;
}

export function BackButton({
  fallbackTo = "/",
  label = "Go back",
  className,
}: BackButtonProps) {
  const router = useRouter();

  const handleBack = useCallback(
    (e: MouseEvent<HTMLButtonElement>) => {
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
    },
    [fallbackTo, router],
  );

  return (
    <Button
      type="button"
      variant="glass"
      size="icon"
      onClick={handleBack}
      aria-label={label}
      title={label}
      className={cn(
        "size-10 cursor-pointer rounded-full bg-background/60 text-foreground shadow-sm transition hover:bg-foreground/20 active:scale-95 [&_svg]:size-5",
        className,
      )}
    >
      <ArrowLeft aria-hidden="true" />
    </Button>
  );
}
