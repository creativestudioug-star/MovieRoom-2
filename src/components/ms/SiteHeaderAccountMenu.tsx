import { useNavigate } from "@tanstack/react-router";
import {
  Gauge,
  Gift,
  Globe2,
  Languages,
  LayoutDashboard,
  LogOut,
  MonitorSmartphone,
  Settings,
  Shield,
  User as UserIcon,
} from "lucide-react";
import { toast } from "sonner";
import type { User } from "@supabase/supabase-js";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { PremiumCrown } from "./Premium";
import type { ContentPreference } from "@/lib/content-preference";
import { useDataSaver } from "@/lib/data-saver";

type SiteHeaderAccountMenuProps = {
  user: User;
  isAdmin: boolean;
  premium: boolean;
  effectivePreference: ContentPreference;
  activeProviderTitle: string | null;
  onSignOut: () => void;
};

export function SiteHeaderAccountMenu({
  user,
  isAdmin,
  premium,
  effectivePreference,
  activeProviderTitle,
  onSignOut,
}: SiteHeaderAccountMenuProps) {
  const navigate = useNavigate();
  const { mode: dataSaverMode, active: dataSaverActive, cycleMode } = useDataSaver();
  const dataSaverLabel =
    dataSaverMode === "on" ? "On" : dataSaverMode === "off" ? "Off" : dataSaverActive ? "Auto (On)" : "Auto";

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="glass"
          size="icon"
          aria-label="Account menu"
          title="Profile"
          className="relative inline-flex size-9 shrink-0 rounded-full border border-border/80 bg-surface/90 text-foreground hover:border-primary/60 hover:bg-accent sm:size-10 [&_svg]:size-5"
        >
          <UserIcon className="size-5" />
          {premium && <PremiumCrown className="absolute -right-1 -top-1.5 text-sm" />}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-60">
        <DropdownMenuLabel className="space-y-1">
          <div className="flex items-center gap-1.5 truncate">
            {premium && <PremiumCrown />}
            <span className="truncate">{user.email}</span>
          </div>
          {activeProviderTitle && (
            <div className="flex items-center gap-1.5 text-[11px] font-medium text-primary">
              {effectivePreference === "translated" ? (
                <Languages className="size-3 shrink-0" />
              ) : (
                <Globe2 className="size-3 shrink-0" />
              )}
              <span className="truncate">{activeProviderTitle}</span>
            </div>
          )}
        </DropdownMenuLabel>
        <DropdownMenuSeparator />
        <DropdownMenuItem onClick={() => navigate({ to: "/account" })}>
          <LayoutDashboard className="mr-2 size-4" /> My account
        </DropdownMenuItem>
        <DropdownMenuItem onClick={() => navigate({ to: "/account", search: { tab: "settings" } })}>
          <Settings className="mr-2 size-4 text-primary" /> Catalogue Settings
        </DropdownMenuItem>
        <DropdownMenuItem
          onClick={() => navigate({ to: "/account", search: { tab: "referrals" } })}
        >
          <Gift className="mr-2 size-4 text-primary" /> Refer &amp; Earn
        </DropdownMenuItem>
        <DropdownMenuItem onClick={() => navigate({ to: "/account", search: { tab: "devices" } })}>
          <MonitorSmartphone className="mr-2 size-4" /> My Devices
        </DropdownMenuItem>
        <DropdownMenuItem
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
        >
          <Gauge className={`mr-2 size-4 ${dataSaverActive ? "text-primary" : ""}`} />
          <span className="flex-1">Data-Saver</span>
          <span className="ml-2 text-xs text-muted-foreground">{dataSaverLabel}</span>
        </DropdownMenuItem>
        {isAdmin && (
          <DropdownMenuItem onClick={() => navigate({ to: "/admin" })}>
            <Shield className="mr-2 size-4" /> Admin dashboard
          </DropdownMenuItem>
        )}
        <DropdownMenuSeparator />
        <DropdownMenuItem onClick={onSignOut}>
          <LogOut className="mr-2 size-4" /> Log out
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
