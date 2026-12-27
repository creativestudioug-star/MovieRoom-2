import { createFileRoute, Link } from "@tanstack/react-router";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { Download, Gift, Loader2, MessageCircle } from "lucide-react";
import { memo, useCallback, useMemo, useState } from "react";
import { toast } from "sonner";
import {
  adminGrantSubscriptionFn,
  exportAdminUserContactsFn,
  getAdminPlansFn,
  getAdminSubscriptionsFn,
  getAdminUsersFn,
  setUserAdminRoleFn,
} from "@/lib/admin.functions";
import { formatDate, formatUGX } from "@/lib/format";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Spinner } from "@/components/ms/PageHeader";
import { AdminPagination } from "@/components/ms/admin/AdminPagination";
import { WhatsAppWelcomeSettingsPanel } from "@/components/ms/admin/WhatsAppWelcomeSettingsPanel";
import { useDebouncedValue } from "@/hooks/use-debounced-value";

export const Route = createFileRoute("/_authenticated/admin/users")({ component: AdminUsers });

type UserRowItem = {
  id: string;
  full_name: string | null;
  email: string;
  phone: string | null;
  created_at: string;
  isAdmin: boolean;
  sub?:
    | {
        user_id: string;
        expires_at: string;
        subscription_plans: { name: string } | null;
      }
    | undefined;
};

const UserRow = memo(function UserRow({
  u,
  now,
  currentUserId,
  disabled,
  onToggleRole,
  onGrantSub,
}: {
  u: UserRowItem;
  now: string;
  currentUserId: string;
  disabled: boolean;
  onToggleRole: (id: string, admin: boolean) => void;
  onGrantSub: (u: UserRowItem) => void;
}) {
  const active = Boolean(u.sub && u.sub.expires_at > now);
  return (
    <tr className="border-t border-border">
      <td className="p-3 font-semibold">{u.full_name || "—"}</td>
      <td className="p-3">{u.email}</td>
      <td className="p-3">{u.phone || "—"}</td>
      <td className="p-3 whitespace-nowrap">{formatDate(u.created_at)}</td>
      <td className="p-3">
        <div className="flex flex-wrap items-center gap-2">
          {u.sub ? (
            <span className={active ? "text-success" : "text-destructive"}>
              {u.sub.subscription_plans?.name || "Plan"} · {active ? "until" : "expired"}{" "}
              {formatDate(u.sub.expires_at)}
            </span>
          ) : (
            <span className="text-muted-foreground">None</span>
          )}
          <Button
            size="sm"
            variant="outline"
            className="h-7 px-2 text-xs"
            onClick={() => onGrantSub(u)}
          >
            <Gift className="size-3" />
            Grant
          </Button>
        </div>
      </td>
      <td className="p-3">
        <Switch
          checked={u.isAdmin}
          disabled={u.id === currentUserId || disabled}
          onCheckedChange={(v) => onToggleRole(u.id, v)}
          aria-label="Admin role"
        />
      </td>
    </tr>
  );
});

function AdminUsers() {
  const qc = useQueryClient();
  const { userId } = Route.useRouteContext();
  const fetchUsers = useServerFn(getAdminUsersFn);
  const exportContacts = useServerFn(exportAdminUserContactsFn);
  const fetchSubs = useServerFn(getAdminSubscriptionsFn);
  const fetchPlans = useServerFn(getAdminPlansFn);
  const setUserRole = useServerFn(setUserAdminRoleFn);
  const grantSub = useServerFn(adminGrantSubscriptionFn);

  const [tab, setTab] = useState<"users" | "subscriptions" | "whatsapp">("users");

  // Users tab state
  const [q, setQ] = useState("");
  const debouncedQ = useDebouncedValue(q, 250);
  const [roleFilter, setRoleFilter] = useState<"all" | "admin">("all");
  const [subFilter, setSubFilter] = useState<"all" | "active">("all");
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);

  // Grant subscription dialog state
  const [grantTarget, setGrantTarget] = useState<UserRowItem | null>(null);
  const [selectedPlanId, setSelectedPlanId] = useState<string>("");
  const [customDays, setCustomDays] = useState<string>("");
  const [grantNote, setGrantNote] = useState<string>("");

  // Subscriptions tab state
  const [subSearch, setSubSearch] = useState("");
  const debouncedSubSearch = useDebouncedValue(subSearch, 250);
  const [subStatus, setSubStatus] = useState<"all" | "active" | "expired">("all");
  const [subPage, setSubPage] = useState(1);
  const [subPageSize, setSubPageSize] = useState(25);

  const usersQuery = useQuery({
    queryKey: ["admin-users", page, pageSize, debouncedQ, roleFilter, subFilter],
    queryFn: () =>
      fetchUsers({
        data: {
          page,
          pageSize,
          search: debouncedQ || undefined,
          role: roleFilter,
          subscriptionStatus: subFilter,
        },
      }),
    placeholderData: keepPreviousData,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });

  const subsQuery = useQuery({
    queryKey: ["admin-subscriptions", subPage, subPageSize, subStatus, debouncedSubSearch],
    queryFn: () =>
      fetchSubs({
        data: {
          page: subPage,
          pageSize: subPageSize,
          status: subStatus,
          search: debouncedSubSearch || undefined,
        },
      }),
    enabled: tab === "subscriptions",
    placeholderData: keepPreviousData,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });

  const plansQuery = useQuery({
    queryKey: ["admin-plans"],
    queryFn: () => fetchPlans(),
    enabled: Boolean(grantTarget),
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });

  const toggle = useMutation({
    mutationFn: async ({ id, admin }: { id: string; admin: boolean }) => {
      await setUserRole({ data: { targetUserId: id, makeAdmin: admin } });
    },
    onSuccess: () => {
      toast.success("Role updated");
      void qc.invalidateQueries({ queryKey: ["admin-users"] });
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const grantMutation = useMutation({
    mutationFn: async (payload: {
      targetUserId: string;
      planId: string;
      durationDays?: number;
      note?: string;
    }) => grantSub({ data: payload }),
    onSuccess: (res) => {
      toast.success(
        `Granted ${res.planName} (${res.durationDays} days) until ${formatDate(res.expiresAt)}.`,
      );
      setGrantTarget(null);
      setSelectedPlanId("");
      setCustomDays("");
      setGrantNote("");
      void qc.invalidateQueries({ queryKey: ["admin-users"] });
      void qc.invalidateQueries({ queryKey: ["admin-subscriptions"] });
      void qc.invalidateQueries({ queryKey: ["admin-overview"] });
    },
    onError: (e: Error) => toast.error(e.message || "Could not grant subscription"),
  });

  const exportContactsMutation = useMutation({
    mutationFn: () =>
      exportContacts({
        data: {
          search: debouncedQ || undefined,
          role: roleFilter,
          subscriptionStatus: subFilter,
        },
      }),
    onSuccess: (res) => {
      if (res.count === 0) {
        toast.info("No matching user contacts to export.");
        return;
      }
      const blob = new Blob([res.csv], { type: "text/csv;charset=utf-8;" });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = res.filename;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      toast.success(
        `Exported ${res.count.toLocaleString()} contact${res.count === 1 ? "" : "s"} (${res.withPhoneCount.toLocaleString()} with phone numbers).`,
      );
    },
    onError: (e: Error) => toast.error(e.message || "Could not export user contacts"),
  });

  const handleToggleRole = useCallback(
    (id: string, admin: boolean) => {
      toggle.mutate({ id, admin });
    },
    [toggle],
  );

  const handleOpenGrant = useCallback((u: UserRowItem) => {
    setGrantTarget(u);
    setSelectedPlanId("");
    setCustomDays("");
    setGrantNote("");
  }, []);

  const rows = useMemo<UserRowItem[]>(() => {
    const res = usersQuery.data;
    if (!res) return [];
    const adminSet = new Set(res.roles.filter((r) => r.role === "admin").map((r) => r.user_id));
    const latestSubByUser = new Map<string, (typeof res.subs)[number]>();
    for (const s of res.subs) {
      if (!latestSubByUser.has(s.user_id)) latestSubByUser.set(s.user_id, s);
    }
    return res.profiles.map((u) => {
      const s = latestSubByUser.get(u.id);
      return {
        ...u,
        isAdmin: adminSet.has(u.id),
        sub: s
          ? {
              user_id: s.user_id,
              expires_at: s.expires_at,
              subscription_plans: s.subscription_plans as { name: string } | null,
            }
          : undefined,
      };
    });
  }, [usersQuery.data]);

  const now = useMemo(() => {
    const ts = Math.max(usersQuery.dataUpdatedAt, subsQuery.dataUpdatedAt);
    return new Date(ts > 0 ? ts : Date.now()).toISOString();
  }, [usersQuery.dataUpdatedAt, subsQuery.dataUpdatedAt]);

  const availablePlans = plansQuery.data ?? [];
  const effectivePlanId = selectedPlanId || availablePlans[0]?.id || "";
  const activePlan = availablePlans.find((p) => p.id === effectivePlanId) ?? null;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-3xl sm:text-5xl">Users</h1>
        <Button asChild variant="outline" size="sm">
          <Link to="/admin/whatsapp-welcome">
            <MessageCircle className="size-4" />
            WhatsApp Welcome Message
          </Link>
        </Button>
      </div>

      <Tabs value={tab} onValueChange={(v) => setTab(v as "users" | "subscriptions" | "whatsapp")}>
        <TabsList>
          <TabsTrigger value="users">
            Accounts {usersQuery.data ? `(${usersQuery.data.total.toLocaleString()})` : ""}
          </TabsTrigger>
          <TabsTrigger value="subscriptions">
            Subscriptions {subsQuery.data ? `(${subsQuery.data.total.toLocaleString()})` : ""}
          </TabsTrigger>
          <TabsTrigger value="whatsapp" className="gap-1.5">
            <MessageCircle className="size-3.5" />
            WhatsApp Welcome
          </TabsTrigger>
        </TabsList>

        <TabsContent value="users" className="mt-4 space-y-4">
          <div className="flex flex-wrap items-center gap-2.5">
            <Input
              placeholder="Search name, email or phone…"
              value={q}
              onChange={(e) => {
                setQ(e.target.value);
                setPage(1);
              }}
              className="w-full bg-surface sm:w-64"
            />
            <Select
              value={roleFilter}
              onValueChange={(v) => {
                setRoleFilter(v as "all" | "admin");
                setPage(1);
              }}
            >
              <SelectTrigger className="w-36 bg-surface">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All roles</SelectItem>
                <SelectItem value="admin">Admins only</SelectItem>
              </SelectContent>
            </Select>
            <Select
              value={subFilter}
              onValueChange={(v) => {
                setSubFilter(v as "all" | "active");
                setPage(1);
              }}
            >
              <SelectTrigger className="w-44 bg-surface">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All subscriptions</SelectItem>
                <SelectItem value="active">Active subscribers</SelectItem>
              </SelectContent>
            </Select>
            <Button
              type="button"
              variant="outline"
              disabled={exportContactsMutation.isPending || usersQuery.isLoading}
              onClick={() => exportContactsMutation.mutate()}
              className="sm:ml-auto"
              data-testid="export-user-contacts-btn"
            >
              {exportContactsMutation.isPending ? (
                <Loader2 className="size-4 animate-spin" />
              ) : (
                <Download className="size-4" />
              )}
              {exportContactsMutation.isPending ? "Exporting…" : "Export Contacts (CSV)"}
            </Button>
          </div>

          {usersQuery.isLoading ? (
            <Spinner />
          ) : (
            <div className="overflow-hidden rounded-xl border border-border">
              <div className="overflow-x-auto">
                <table className="w-full min-w-[680px] text-sm">
                  <thead className="bg-surface text-left text-muted-foreground">
                    <tr>
                      <th className="p-3">Name</th>
                      <th className="p-3">Email</th>
                      <th className="p-3">Phone</th>
                      <th className="p-3">Joined</th>
                      <th className="p-3">Subscription</th>
                      <th className="p-3">Admin</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((u) => (
                      <UserRow
                        key={u.id}
                        u={u}
                        now={now}
                        currentUserId={userId}
                        disabled={toggle.isPending}
                        onToggleRole={handleToggleRole}
                        onGrantSub={handleOpenGrant}
                      />
                    ))}
                    {rows.length === 0 && (
                      <tr>
                        <td colSpan={6} className="p-10 text-center text-muted-foreground">
                          No matching users found.
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
              <AdminPagination
                page={usersQuery.data?.page ?? page}
                pageSize={pageSize}
                total={usersQuery.data?.total ?? 0}
                totalPages={usersQuery.data?.totalPages ?? 1}
                isFetching={usersQuery.isFetching}
                onPageChange={setPage}
                onPageSizeChange={(n) => {
                  setPageSize(n);
                  setPage(1);
                }}
                itemLabel="users"
              />
            </div>
          )}
        </TabsContent>

        <TabsContent value="subscriptions" className="mt-4 space-y-4">
          <div className="flex flex-wrap items-center gap-2.5">
            <Input
              placeholder="Search subscriber name, email or phone…"
              value={subSearch}
              onChange={(e) => {
                setSubSearch(e.target.value);
                setSubPage(1);
              }}
              className="w-full bg-surface sm:w-72"
            />
            <Select
              value={subStatus}
              onValueChange={(v) => {
                setSubStatus(v as "all" | "active" | "expired");
                setSubPage(1);
              }}
            >
              <SelectTrigger className="w-40 bg-surface">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All statuses</SelectItem>
                <SelectItem value="active">Active</SelectItem>
                <SelectItem value="expired">Expired</SelectItem>
              </SelectContent>
            </Select>
          </div>

          {subsQuery.isLoading ? (
            <Spinner />
          ) : (
            <div className="overflow-hidden rounded-xl border border-border">
              <div className="overflow-x-auto">
                <table className="w-full min-w-[680px] text-sm">
                  <thead className="bg-surface text-left text-muted-foreground">
                    <tr>
                      <th className="p-3">User</th>
                      <th className="p-3">Plan</th>
                      <th className="p-3">Price</th>
                      <th className="p-3">Started</th>
                      <th className="p-3">Expires</th>
                      <th className="p-3">Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(subsQuery.data?.items ?? []).map((s) => {
                      const prof = s.profiles as { full_name?: string; email?: string } | null;
                      const plan = s.subscription_plans as {
                        name?: string;
                        price_ugx?: number;
                      } | null;
                      const isActive = s.expires_at > now;
                      return (
                        <tr key={s.id} className="border-t border-border">
                          <td className="p-3">
                            <p className="font-medium">{prof?.full_name || "—"}</p>
                            <p className="text-xs text-muted-foreground">{prof?.email || s.user_id.slice(0, 8)}</p>
                          </td>
                          <td className="p-3">{plan?.name || "—"}</td>
                          <td className="p-3 whitespace-nowrap">
                            {plan?.price_ugx != null ? formatUGX(plan.price_ugx) : "—"}
                          </td>
                          <td className="p-3 whitespace-nowrap">
                            {formatDate(s.starts_at || s.created_at)}
                          </td>
                          <td className="p-3 whitespace-nowrap">{formatDate(s.expires_at)}</td>
                          <td className="p-3">
                            <span className={isActive ? "text-success" : "text-destructive"}>
                              {isActive ? "Active" : "Expired"}
                            </span>
                          </td>
                        </tr>
                      );
                    })}
                    {(subsQuery.data?.items?.length ?? 0) === 0 && (
                      <tr>
                        <td colSpan={6} className="p-10 text-center text-muted-foreground">
                          No subscriptions found.
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
              <AdminPagination
                page={subsQuery.data?.page ?? subPage}
                pageSize={subPageSize}
                total={subsQuery.data?.total ?? 0}
                totalPages={subsQuery.data?.totalPages ?? 1}
                isFetching={subsQuery.isFetching}
                onPageChange={setSubPage}
                onPageSizeChange={(n) => {
                  setSubPageSize(n);
                  setSubPage(1);
                }}
                itemLabel="subscriptions"
              />
            </div>
          )}
        </TabsContent>

        <TabsContent value="whatsapp" className="mt-4">
          <WhatsAppWelcomeSettingsPanel compact />
        </TabsContent>
      </Tabs>

      <Dialog
        open={Boolean(grantTarget)}
        onOpenChange={(open) => {
          if (!open && !grantMutation.isPending) {
            setGrantTarget(null);
            setSelectedPlanId("");
            setCustomDays("");
            setGrantNote("");
          }
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Grant subscription</DialogTitle>
            <DialogDescription>
              Activate or extend premium access for{" "}
              <b className="text-foreground">{grantTarget?.email}</b>.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4 py-2">
            <div className="space-y-1.5">
              <Label>Subscription plan</Label>
              <Select value={effectivePlanId} onValueChange={setSelectedPlanId}>
                <SelectTrigger className="bg-surface">
                  <SelectValue placeholder={plansQuery.isLoading ? "Loading subscriptions…" : "Choose a plan"} />
                </SelectTrigger>
                <SelectContent>
                  {availablePlans.map((plan) => (
                    <SelectItem key={plan.id} value={plan.id}>
                      {plan.name} — {formatUGX(plan.price_ugx)} ({plan.duration_days} days)
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="grant-days">Duration in days (optional override)</Label>
              <Input
                id="grant-days"
                type="number"
                min={1}
                max={3650}
                placeholder={activePlan ? String(activePlan.duration_days) : "30"}
                value={customDays}
                onChange={(e) => setCustomDays(e.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="grant-note">Reason / payment note (optional)</Label>
              <Input
                id="grant-note"
                placeholder="e.g. Manual confirmation of Mobile Money payment"
                value={grantNote}
                onChange={(e) => setGrantNote(e.target.value)}
                maxLength={300}
              />
            </div>
          </div>
          <DialogFooter>
            <Button
              variant="outline"
              disabled={grantMutation.isPending}
              onClick={() => setGrantTarget(null)}
            >
              Cancel
            </Button>
            <Button
              disabled={!grantTarget || !effectivePlanId || grantMutation.isPending}
              onClick={() => {
                if (!grantTarget || !effectivePlanId) return;
                const parsedDays = customDays.trim() ? Number.parseInt(customDays, 10) : undefined;
                if (parsedDays !== undefined && (!Number.isFinite(parsedDays) || parsedDays < 1 || parsedDays > 3650)) {
                  toast.error("Duration must be between 1 and 3650 days.");
                  return;
                }
                grantMutation.mutate({
                  targetUserId: grantTarget.id,
                  planId: effectivePlanId,
                  ...(parsedDays !== undefined ? { durationDays: parsedDays } : {}),
                  ...(grantNote.trim() ? { note: grantNote.trim() } : {}),
                });
              }}
            >
              {grantMutation.isPending ? "Granting…" : "Grant Subscription"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
