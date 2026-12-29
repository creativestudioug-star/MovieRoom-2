import { Link } from "@tanstack/react-router";
import moviestreamLogo from "@/assets/images/moviestream_logo_sm.webp";
import { cn } from "@/lib/utils";

export function LogoMark({ className }: { className?: string }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "relative inline-flex size-8 shrink-0 items-center justify-center overflow-hidden rounded-lg border border-primary/35 bg-[#09090D] shadow-sm shadow-primary/20",
        className,
      )}
    >
      <img
        src={moviestreamLogo}
        alt=""
        width={32}
        height={32}
        loading="eager"
        decoding="async"
        referrerPolicy="no-referrer"
        className="size-full scale-[1.36] object-cover"
      />
    </span>
  );
}

export function Logo({ className }: { className?: string }) {
  return (
    <Link
      to="/"
      activeOptions={{ exact: true, includeSearch: false }}
      activeProps={{ className: "" }}
      className={cn("flex items-center gap-1.5 sm:gap-2.5", className)}
      aria-label="MovieStream home"
    >
      <LogoMark className="size-7 sm:size-8" />
      <span className="font-display text-xl leading-none tracking-wider sm:text-2xl">
        Movie<span className="text-primary">Stream</span>
      </span>
    </Link>
  );
}
