import { Link, useRouterState } from "@tanstack/react-router";
import { Clapperboard, Crown, Home, Tv, User } from "lucide-react";
import { useAuth } from "@/hooks/use-auth";
import { cn } from "@/lib/utils";

export function MobileBottomNav() {
  const { user, contentPreference } = useAuth();
  const pathname = useRouterState({
    select: (s) => (s.resolvedLocation ?? s.location).pathname,
  });
  const searchStr = useRouterState({
    select: (s) => (s.resolvedLocation ?? s.location).searchStr ?? "",
  });

  const isNonTranslated = Boolean(user && contentPreference === "non_translated");
  const searchParams = new URLSearchParams(searchStr.startsWith("?") ? searchStr.slice(1) : searchStr);
  const originalsType = searchParams.get("type");

  const homeActive = pathname === "/";
  const moviesActive =
    pathname === "/movies" ||
    pathname.startsWith("/movie/") ||
    (isNonTranslated && pathname === "/originals" && originalsType !== "tv");
  const seriesActive =
    pathname === "/series" ||
    pathname.startsWith("/series/") ||
    (isNonTranslated && pathname === "/originals" && originalsType === "tv");
  const subscriptionsActive =
    pathname === "/plans" ||
    pathname.startsWith("/plans/") ||
    pathname === "/subscribe" ||
    pathname.startsWith("/subscribe/");
  const profileActive =
    pathname === "/account" ||
    pathname.startsWith("/account/") ||
    pathname === "/watchlist" ||
    pathname === "/history" ||
    pathname === "/devices" ||
    pathname === "/referrals";

  const items = [
    {
      key: "home",
      label: "Home",
      to: "/",
      icon: Home,
      active: homeActive,
      fillWhenActive: true,
    },
    {
      key: "movies",
      label: "Movies",
      to: isNonTranslated ? "/originals" : "/movies",
      search: isNonTranslated ? { view: "browse", type: "movie" } : undefined,
      icon: Clapperboard,
      active: moviesActive,
      fillWhenActive: false,
    },
    {
      key: "series",
      label: "Series",
      to: isNonTranslated ? "/originals" : "/series",
      search: isNonTranslated ? { view: "browse", type: "tv" } : undefined,
      icon: Tv,
      active: seriesActive,
      fillWhenActive: false,
    },
    {
      key: "subscriptions",
      label: "Subscriptions",
      to: "/plans",
      icon: Crown,
      active: subscriptionsActive,
      fillWhenActive: false,
    },
    {
      key: "profile",
      label: "Profile",
      to: user ? "/account" : "/auth",
      icon: User,
      active: profileActive,
      fillWhenActive: false,
    },
  ] as const;

  return (
    <nav
      aria-label="Mobile navigation"
      className="fixed inset-x-0 bottom-0 z-40 border-t border-white/10 bg-[#07070a]/95 pb-[env(safe-area-inset-bottom)] backdrop-blur-md md:hidden"
    >
      <div className="mx-auto grid h-[68px] max-w-lg grid-cols-5 items-center px-1">
        {items.map((item) => {
          const Icon = item.icon;
          return (
            <Link
              key={item.key}
              to={item.to}
              {...("search" in item && item.search ? { search: item.search } : {})}
              aria-current={item.active ? "page" : undefined}
              className="flex min-h-[56px] min-w-0 flex-col items-center justify-center rounded-xl transition-colors active:scale-95"
            >
              <span
                className={cn(
                  "flex h-9 w-12 items-center justify-center rounded-full transition-colors sm:w-14",
                  item.active ? "bg-primary/20 text-primary" : "text-[#b6bcc8]",
                )}
              >
                <Icon
                  className="size-[22px] shrink-0"
                  strokeWidth={item.active ? 2.2 : 1.85}
                  fill={item.active && item.fillWhenActive ? "currentColor" : "none"}
                />
              </span>
              <span
                className={cn(
                  "mt-0.5 max-w-full truncate px-0.5 text-[10px] leading-tight tracking-tight",
                  item.active ? "font-semibold text-primary" : "font-medium text-[#b6bcc8]",
                )}
              >
                {item.label}
              </span>
            </Link>
          );
        })}
      </div>
    </nav>
  );
}
