import { useCallback, useEffect, useRef } from "react";
import { useRouter } from "@tanstack/react-router";
import { ArrowLeft } from "lucide-react";
import { Button } from "@/components/ui/button";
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
    | "/vidsrc"
    | "/scrphd"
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
  const fallbackTimerRef = useRef<number | undefined>(undefined);

  useEffect(() => {
    return () => {
      if (fallbackTimerRef.current !== undefined) {
        window.clearTimeout(fallbackTimerRef.current);
      }
    };
  }, []);

  const handleBack = useCallback(() => {
    const beforePath = window.location.pathname + window.location.search + window.location.hash;

    if (router.history.canGoBack()) {
      router.history.back();
      window.clearTimeout(fallbackTimerRef.current);
      fallbackTimerRef.current = window.setTimeout(() => {
        const currentPath = window.location.pathname + window.location.search + window.location.hash;
        if (currentPath === beforePath) {
          void router.navigate({ to: fallbackTo, replace: true });
        }
      }, 150);
    } else {
      void router.navigate({ to: fallbackTo, replace: true });
    }
  }, [fallbackTo, router]);

  return (
    <Button
      type="button"
      variant="glass"
      size="icon"
      onClick={handleBack}
      aria-label={label}
      title={label}
      className={cn(
        "size-10 rounded-full bg-background/60 text-foreground shadow-sm hover:bg-foreground/20 [&_svg]:size-5",
        className,
      )}
    >
      <ArrowLeft aria-hidden="true" />
    </Button>
  );
}
