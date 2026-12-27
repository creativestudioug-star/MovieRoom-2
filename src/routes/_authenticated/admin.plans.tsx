import { createFileRoute } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { memo, useState, type FormEvent } from "react";
import { toast } from "sonner";
import { Plus, Trash2 } from "lucide-react";
import { deleteAdminPlanFn, getAdminPlansFn, saveAdminPlanFn } from "@/lib/admin.functions";
import { invalidateCatalogClientAndServer, plansQuery } from "@/lib/catalog";
import { daysToDuration, durationToDays, type DurationUnit } from "@/lib/subscription-rules";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { Spinner } from "@/components/ms/PageHeader";

export const Route = createFileRoute("/_authenticated/admin/plans")({ component: AdminPlans });

type Plan = Awaited<ReturnType<NonNullable<ReturnType<typeof plansQuery>["queryFn"]>>>[number];

function readForm(e: FormEvent<HTMLFormElement>) {
  const f = new FormData(e.currentTarget);
  return {
    name: String(f.get("name")).trim(),
    description: String(f.get("description") ?? "").trim(),
    price_ugx: Number(f.get("price")),
    duration_days: durationToDays(Number(f.get("amount")), String(f.get("unit")) as DurationUnit),
    features: String(f.get("features")).split("\n").map((s) => s.trim()).filter(Boolean),
    is_recommended: f.get("rec") === "on",
    active: f.get("active") === "on",
    sort_order: Number(f.get("sort") || 0),
  };
}

const PlanForm = memo(function PlanForm({
  plan,
  onSubmit,
  onDelete,
  submitLabel,
}: {
  plan?: Plan;
  onSubmit: (e: FormEvent<HTMLFormElement>) => void;
  onDelete?: () => void;
  submitLabel: string;
}) {
  const d = daysToDuration(plan?.duration_days ?? 30);
  return (
    <form onSubmit={onSubmit} className="min-w-0 space-y-3 rounded-2xl border border-border bg-surface p-4 sm:p-5">
      <div className="space-y-1.5"><Label>Name</Label><Input name="name" required defaultValue={plan?.name} className="bg-background" /></div>
      <div className="space-y-1.5"><Label>Description</Label><Textarea name="description" rows={2} defaultValue={plan?.description} className="bg-background" /></div>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
        <div className="space-y-1.5"><Label>Price (UGX)</Label><Input name="price" type="number" required min={500} defaultValue={plan?.price_ugx} className="bg-background" /></div>
        <div className="space-y-1.5"><Label>Length</Label><Input name="amount" type="number" required min={1} defaultValue={d.amount} className="bg-background" /></div>
        <div className="space-y-1.5"><Label>Unit</Label>
          <select name="unit" defaultValue={d.unit} className="h-10 w-full rounded-md border border-input bg-background px-2 text-sm">
            <option value="days">Days</option><option value="weeks">Weeks</option><option value="months">Months</option><option value="years">Years</option>
          </select>
        </div>
      </div>
      <div className="space-y-1.5"><Label>Features (one per line)</Label><Textarea name="features" rows={4} defaultValue={plan?.features.join("\n")} className="bg-background" /></div>
      <div className="space-y-1.5"><Label>Display order</Label><Input name="sort" type="number" defaultValue={plan?.sort_order ?? 0} className="bg-background" /></div>
      <label className="flex items-center gap-2 text-sm"><Switch name="rec" defaultChecked={plan?.is_recommended ?? false} /> Recommended / popular</label>
      <label className="flex items-center gap-2 text-sm"><Switch name="active" defaultChecked={plan?.active ?? true} /> Visible on the subscriptions page</label>
      <div className="flex gap-2">
        <Button type="submit" variant="hero" className="flex-1">{submitLabel}</Button>
        {onDelete && <Button type="button" variant="ghost" size="icon" aria-label="Delete plan" onClick={onDelete}><Trash2 /></Button>}
      </div>
    </form>
  );
});

function AdminPlans() {
  const qc = useQueryClient();
  const fetchPlans = useServerFn(getAdminPlansFn);
  const savePlan = useServerFn(saveAdminPlanFn);
  const deletePlan = useServerFn(deleteAdminPlanFn);
  const [adding, setAdding] = useState(false);
  const [pendingDeletePlan, setPendingDeletePlan] = useState<Plan | null>(null);
  const { data: plans = [], isLoading } = useQuery({
    queryKey: ["admin-plans"],
    queryFn: () => fetchPlans(),
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ["admin-plans"] });
    void invalidateCatalogClientAndServer(qc);
  };
  if (isLoading) return <Spinner />;
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-3xl sm:text-5xl">Subscriptions</h1>
        <Button variant="hero" onClick={() => setAdding((a) => !a)}><Plus /> {adding ? "Close" : "New plan"}</Button>
      </div>
      <p className="text-sm text-muted-foreground">Changes apply to new purchases. People who already paid keep the terms they bought.</p>
      <div className="grid gap-4 lg:grid-cols-3">
        {adding && (
          <PlanForm
            submitLabel="Create plan"
            onSubmit={async (e) => {
              e.preventDefault();
              try {
                const v = readForm(e);
                const code = `${v.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "plan"}-${Math.random().toString(36).slice(2, 6)}`;
                await savePlan({ data: { ...v, code } });
                toast.success("Plan created");
                setAdding(false);
                refresh();
              } catch (err) {
                toast.error(err instanceof Error ? err.message : "Failed to create plan");
              }
            }}
          />
        )}
        {plans.map((p) => (
          <PlanForm
            key={p.id + p.duration_days}
            plan={p}
            submitLabel={`Save ${p.name}`}
            onSubmit={async (e) => {
              e.preventDefault();
              try {
                await savePlan({ data: { id: p.id, code: p.code, ...readForm(e) } });
                toast.success("Plan saved");
                refresh();
              } catch (err) {
                toast.error(err instanceof Error ? err.message : "Failed to save plan");
              }
            }}
            onDelete={() => setPendingDeletePlan(p)}
          />
        ))}
      </div>

      <AlertDialog open={!!pendingDeletePlan} onOpenChange={(o) => !o && setPendingDeletePlan(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete the {pendingDeletePlan?.name} plan?</AlertDialogTitle>
            <AlertDialogDescription>
              Subscriptions with existing purchases cannot be deleted — turn off “Visible” to hide them instead.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={async () => {
                if (!pendingDeletePlan) return;
                const target = pendingDeletePlan;
                setPendingDeletePlan(null);
                try {
                  await deletePlan({ data: { id: target.id } });
                  toast.success("Plan deleted");
                  refresh();
                } catch {
                  toast.error("This plan has purchases, so it can't be deleted. Turn off “Visible” to hide it instead.");
                }
              }}
            >
              Delete plan
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
