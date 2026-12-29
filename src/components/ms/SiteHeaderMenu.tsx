import { Link } from "@tanstack/react-router";
import type { ComponentType } from "react";
import {
  Gauge,
  Gift,
  Globe2,
  Languages,
  LayoutDashboard,
  LogOut,
  MonitorSmartphone,
  Search,
  Settings,
  Shield,
} from "lucide-react";
import { toast } from "sonner";
import type { User } from "@supabase/supabase-js";
import { Logo } from "./Logo";
import { PremiumCrown } from "./Premium";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import type { ContentPreference } from "@/lib/content-preference";
import { useDataSaver } from "@/lib/data-saver";

export type HeaderNavItem = {
  key: string;
  to: string;
  search?: Record<string, string>;
  label: string;
  icon: ComponentType<{ className?: string }>;
  exact?: boolean;
};

type SiteHeaderMenuProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  navItems: HeaderNavItem[];
  user: User | null;
  isAdmin: boolean;
  premium: boolean;
  effectivePreference: ContentPreference;
  activeProviderTitle: string | null;
  onSignOut: () => void;
};

export function SiteHeaderMenu({
  open,
  onOpenChange,
  navItems,
  user,
  isAdmin,
  premium,
  effectivePreference,
  activeProviderTitle,
  onSignOut,
}: SiteHeaderMenuProps) {
  const close = () => onOpenChange(false);
  const { mode: dataSaverMode, active: dataSaverActive, cycleMode } = useDataSaver();
  const dataSaverLabel =
    dataSaverMode === "on" ? "On" : dataSaverMode === "off" ? "Off" : dataSaverActive ? "Auto (On)" : "Auto";

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="right" className="flex w-72 max-w-[85vw] flex-col p-5">
        <SheetTitle className="sr-only">Navigation menu</SheetTitle>
        <div className="mb-4 border-b border-border pb-4 pr-8">
          <Logo />
          {user && (
            <p className="mt-2 flex items-center gap-1.5 truncate text-xs text-muted-foreground">
              {premium && <PremiumCrown />}
              <span className="truncate">{user.email}</span>
            </p>
          )}
          {activeProviderTitle && (
            <p className="mt-1.5 flex items-center gap-1.5 text-[11px] font-medium text-primary">
              {effectivePreference === "translated" ? (
                <Languages className="size-3 shrink-0" />
              ) : (
                <Globe2 className="size-3 shrink-0" />
              )}
              <span className="truncate">{activeProviderTitle}</span>
            </p>
          )}
        </div>
        <nav
          className="flex flex-1 flex-col gap-1 overflow-y-auto"
          aria-label="Mobile navigation"
        >
          {navItems.map((n) => (
            <Link
              onClick={close}
              key={n.key}
              to={n.to}
              {...(n.search ? { search: n.search } : {})}
              activeOptions={{ exact: Boolean(n.exact), includeSearch: Boolean(n.search) }}
              className="flex min-h-[44px] items-center gap-3 rounded-lg px-3 py-2.5 text-base font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
              activeProps={{ className: "bg-accent text-foreground font-semibold" }}
            >
              <n.icon className="size-4 shrink-0" />
              {n.label}
            </Link>
          ))}
          <Link
            onClick={close}
            to="/search"
            search={{}}
            className="flex min-h-[44px] items-center gap-3 rounded-lg px-3 py-2.5 text-base font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            activeProps={{ className: "bg-accent text-foreground font-semibold" }}
          >
            <Search className="size-4 shrink-0" />
            Search
          </Link>
          {user && (
            <>
              <div className="my-2 border-t border-border" />
              <Link
                onClick={close}
                to="/account"
                className="flex min-h-[44px] items-center gap-3 rounded-lg px-3 py-2.5 text-base font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                activeProps={{ className: "bg-accent text-foreground font-semibold" }}
              >
                <LayoutDashboard className="size-4 shrink-0" />
                My account
              </Link>
              <Link
                onClick={close}
                to="/account"
                search={{ tab: "settings" }}
                className="flex min-h-[44px] items-center gap-3 rounded-lg px-3 py-2.5 text-base font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
              >
                <Settings className="size-4 shrink-0 text-primary" />
                Catalogue Settings
              </Link>
              <Link
                onClick={close}
                to="/account"
                search={{ tab: "referrals" }}
                className="flex min-h-[44px] items-center gap-3 rounded-lg px-3 py-2.5 text-base font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
              >
                <Gift className="size-4 shrink-0 text-primary" />
                Refer &amp; Earn
              </Link>
              <Link
                onClick={close}
                to="/account"
                search={{ tab: "devices" }}
                className="flex min-h-[44px] items-center gap-3 rounded-lg px-3 py-2.5 text-base font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
              >
                <MonitorSmartphone className="size-4 shrink-0" />
                My Devices
              </Link>
              {isAdmin && (
                <Link
                  onClick={close}
                  to="/admin"
                  className="flex min-h-[44px] items-center gap-3 rounded-lg px-3 py-2.5 text-base font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                  activeProps={{ className: "bg-accent text-foreground font-semibold" }}
                >
                  <Shield className="size-4 shrink-0" />
                  Admin dashboard
                </Link>
              )}
            </>
          )}
          <div className="my-2 border-t border-border" />
          <button
            type="button"
            onClick={() => {
              const next = cycleMode();
              toast.info(
                next === "on"
                  ? "Data-Saver on — lower image sizes & 480p max video"
                  : next === "off"
                    ? "Data-Saver off — standard quality"
                    : "Data-Saver set to Auto",
              );
            }}
            className="flex min-h-[44px] w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left text-base font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            <Gauge className={`size-4 shrink-0 ${dataSaverActive ? "text-primary" : ""}`} />
            <span className="flex-1">Data-Saver</span>
            <span className="text-xs font-semibold text-foreground/80">{dataSaverLabel}</span>
          </button>
        </nav>
        <div className="mt-4 border-t border-border pt-4">
          {user ? (
            <Button
              type="button"
              variant="secondary"
              className="min-h-[44px] w-full justify-center"
              onClick={() => {
                close();
                onSignOut();
              }}
            >
              <LogOut className="size-4" /> Log out
            </Button>
          ) : (
            <Button asChild variant="hero" className="min-h-[44px] w-full">
              <Link onClick={close} to="/auth">
                Login / Register
              </Link>
            </Button>
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}
