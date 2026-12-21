import { useCallback, type MouseEvent } from "react";
import { useRouter } from "@tanstack/react-router";
import { ArrowLeft } from "lucide-react";
import { Button } from "@/components/ui/button";
import { popPreviousBrowseLocation } from "@/lib/nav-history";
import { cn } from "@/lib/utils";

interface BackButtonProps {
  fallbackTo?:
    | "/"
    | "/movies"
    | "/series"
    | "/originals"
    | "/nollywood"
    | "/sports"
    | "/rivestream"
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
      const currentHref =
        typeof window !== "undefined"
          ? `${window.location.pathname}${window.location.search}`
          : "/";
      const target = popPreviousBrowseLocation(currentHref, fallbackTo);
      void router.navigate({ href: target });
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
