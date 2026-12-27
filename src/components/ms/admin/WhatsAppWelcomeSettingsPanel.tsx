import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import {
  CheckCircle2,
  Globe,
  KeyRound,
  Loader2,
  MessageCircle,
  RefreshCw,
  RotateCcw,
  Save,
  Send,
  XCircle,
} from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import {
  getAdminWhatsAppWelcomeSettingsFn,
  sendTestWhatsAppWelcomeFn,
  updateAdminWhatsAppWelcomeSettingsFn,
  type ReawapSendResult,
} from "@/lib/whatsapp-welcome.functions";

const DEFAULT_WELCOME_MESSAGE = "Welcome to MovieStream! Do you need any help?";
const DEFAULT_API_BASE_URL = "https://reawap.com/api/v1";

function renderPreviewText(template: string, sampleName: string): string {
  const base = template.trim() || DEFAULT_WELCOME_MESSAGE;
  const cleanName = sampleName.trim();
  const firstName = cleanName ? cleanName.split(/\s+/)[0] ?? "" : "";
  return base
    .replace(/\{\{\s*name\s*\}\}|\{\s*name\s*\}/gi, cleanName || "there")
    .replace(/\{\{\s*first_name\s*\}\}|\{\s*first_name\s*\}/gi, firstName || "there");
}

export function WhatsAppWelcomeSettingsPanel({ compact = false }: { compact?: boolean }) {
  const queryClient = useQueryClient();
  const fetchSettings = useServerFn(getAdminWhatsAppWelcomeSettingsFn);
  const saveSettings = useServerFn(updateAdminWhatsAppWelcomeSettingsFn);
  const sendTest = useServerFn(sendTestWhatsAppWelcomeFn);

  const settingsQuery = useQuery({
    queryKey: ["admin-whatsapp-welcome"],
    queryFn: () => fetchSettings(),
    staleTime: 15_000,
    refetchOnWindowFocus: false,
  });

  const [enabled, setEnabled] = useState(true);
  const [welcomeMessage, setWelcomeMessage] = useState(DEFAULT_WELCOME_MESSAGE);
  const [apiBaseUrl, setApiBaseUrl] = useState(DEFAULT_API_BASE_URL);

  const [testPhone, setTestPhone] = useState("");
  const [testName, setTestName] = useState("Sarah");
  const [testResult, setTestResult] = useState<ReawapSendResult | null>(null);

  useEffect(() => {
    const cfg = settingsQuery.data;
    if (!cfg) return;
    setEnabled(cfg.enabled);
    setWelcomeMessage(cfg.welcomeMessage || DEFAULT_WELCOME_MESSAGE);
    setApiBaseUrl(cfg.apiBaseUrl || DEFAULT_API_BASE_URL);
  }, [settingsQuery.data]);

  const saveMutation = useMutation({
    mutationFn: () =>
      saveSettings({
        data: {
          enabled,
          welcomeMessage: welcomeMessage.trim() || DEFAULT_WELCOME_MESSAGE,
          apiBaseUrl: apiBaseUrl.trim() || DEFAULT_API_BASE_URL,
        },
      }),
    onSuccess: (updated) => {
      queryClient.setQueryData(["admin-whatsapp-welcome"], updated);
      setEnabled(updated.enabled);
      setWelcomeMessage(updated.welcomeMessage);
      setApiBaseUrl(updated.apiBaseUrl);
      toast.success(
        updated.enabled
          ? "WhatsApp welcome message saved and enabled."
          : "WhatsApp welcome message saved (currently disabled).",
      );
      void queryClient.invalidateQueries({ queryKey: ["admin-whatsapp-welcome"] });
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : "Could not save WhatsApp welcome settings.");
    },
  });

  const testMutation = useMutation({
    mutationFn: () =>
      sendTest({
        data: {
          phone: testPhone.trim(),
          sampleName: testName.trim() || "Sarah",
          messageOverride: welcomeMessage.trim() || DEFAULT_WELCOME_MESSAGE,
        },
      }),
    onSuccess: (res) => {
      setTestResult(res);
      if (res.ok) {
        toast.success(`Test WhatsApp message queued for ${res.to}.`);
      } else {
        toast.error(res.error);
      }
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : "Failed to send test WhatsApp message.");
    },
  });

  const cfg = settingsQuery.data;
  const previewText = useMemo(
    () => renderPreviewText(welcomeMessage, testName),
    [welcomeMessage, testName],
  );

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <div className="flex flex-wrap items-center gap-2.5">
            {compact ? (
              <h2 className="text-xl font-semibold text-foreground">WhatsApp Welcome Message</h2>
            ) : (
              <h1 className="font-display text-3xl tracking-wide text-foreground">
                WhatsApp Welcome Message
              </h1>
            )}
            <Badge variant={enabled ? "default" : "secondary"}>
              {enabled ? "Active on Signup" : "Paused"}
            </Badge>
            <Badge
              variant="outline"
              className={
                cfg?.apiKeyConfigured
                  ? "border-emerald-500/40 text-emerald-400"
                  : "border-amber-500/40 text-amber-400"
              }
            >
              {cfg?.apiKeyConfigured ? "REAWAP_API_KEY Set" : "REAWAP_API_KEY Missing"}
            </Badge>
          </div>
          <p className="mt-1 text-sm text-muted-foreground">
            Automatically greet new users on WhatsApp via Reawap when they create a MovieStream
            account. Customize the message they receive anytime.
          </p>
        </div>
        <Button
          variant="outline"
          size="sm"
          onClick={() => void settingsQuery.refetch()}
          disabled={settingsQuery.isFetching}
        >
          <RefreshCw className={`size-4 ${settingsQuery.isFetching ? "animate-spin" : ""}`} />
          Refresh
        </Button>
      </div>

      <div className="grid gap-4 sm:grid-cols-3">
        <Card>
          <CardHeader className="pb-2">
            <CardDescription className="flex items-center gap-1.5">
              <KeyRound className="size-4 text-primary" />
              Reawap Server Credential
            </CardDescription>
            <CardTitle className="text-xl">
              {cfg ? (cfg.apiKeyConfigured ? "Configured (Server Env)" : "Not Configured") : "—"}
            </CardTitle>
          </CardHeader>
          <CardContent>
            <p className="text-xs text-muted-foreground">
              Set <code className="text-[11px]">REAWAP_API_KEY</code> in your server environment
              secrets (never stored in browser code).
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-2">
            <CardDescription className="flex items-center gap-1.5">
              <Globe className="size-4 text-primary" />
              Reawap Endpoint
            </CardDescription>
            <CardTitle className="truncate text-lg">
              {(cfg?.apiBaseUrl ?? DEFAULT_API_BASE_URL) + "/messages"}
            </CardTitle>
          </CardHeader>
          <CardContent>
            <p className="text-xs text-muted-foreground">
              Sends <code className="text-[11px]">POST /messages</code> with Bearer authentication
              and <code className="text-[11px]">{"{ to, text }"}</code>.
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-2">
            <CardDescription className="flex items-center gap-1.5">
              <MessageCircle className="size-4 text-primary" />
              Signup Trigger
            </CardDescription>
            <CardTitle className="text-xl">Web &amp; Mobile Signup</CardTitle>
          </CardHeader>
          <CardContent>
            <p className="text-xs text-muted-foreground">
              Fires automatically once per new account using the phone number entered at signup.
            </p>
          </CardContent>
        </Card>
      </div>

      <div className="grid gap-6 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>Message &amp; Delivery Settings</CardTitle>
            <CardDescription>
              Edit the WhatsApp greeting new users receive immediately after creating an account.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-5">
            <div className="flex items-center justify-between gap-4 rounded-lg border border-border/70 p-3.5">
              <div>
                <Label htmlFor="wa-welcome-enabled" className="text-sm font-medium">
                  Send Welcome Message on Account Creation
                </Label>
                <p className="text-xs text-muted-foreground">
                  When enabled, new users automatically receive the message below on WhatsApp.
                </p>
              </div>
              <Switch
                id="wa-welcome-enabled"
                checked={enabled}
                onCheckedChange={setEnabled}
              />
            </div>

            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <Label htmlFor="wa-welcome-message" className="text-sm font-medium">
                  Welcome Message Text
                </Label>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-7 px-2 text-xs"
                  onClick={() => setWelcomeMessage(DEFAULT_WELCOME_MESSAGE)}
                >
                  <RotateCcw className="size-3" />
                  Reset default
                </Button>
              </div>
              <Textarea
                id="wa-welcome-message"
                rows={4}
                maxLength={1500}
                value={welcomeMessage}
                onChange={(e) => setWelcomeMessage(e.target.value)}
                placeholder={DEFAULT_WELCOME_MESSAGE}
                className="bg-surface"
              />
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                <span>
                  Optional placeholders:{" "}
                  <button
                    type="button"
                    className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-foreground hover:bg-muted/80"
                    onClick={() => setWelcomeMessage((prev) => `${prev} {name}`.trim())}
                  >
                    {"{name}"}
                  </button>{" "}
                  <button
                    type="button"
                    className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-foreground hover:bg-muted/80"
                    onClick={() => setWelcomeMessage((prev) => `${prev} {first_name}`.trim())}
                  >
                    {"{first_name}"}
                  </button>
                </span>
                <span>{welcomeMessage.length} / 1500</span>
              </div>
            </div>

            <div className="space-y-2 rounded-lg border border-border/70 p-3.5">
              <div className="flex items-center justify-between gap-2">
                <Label htmlFor="wa-api-base-url" className="text-sm font-medium">
                  Reawap API Base URL (HTTPS)
                </Label>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-7 px-2 text-xs"
                  onClick={() => setApiBaseUrl(DEFAULT_API_BASE_URL)}
                >
                  Reset default
                </Button>
              </div>
              <Input
                id="wa-api-base-url"
                value={apiBaseUrl}
                onChange={(e) => setApiBaseUrl(e.target.value)}
                placeholder={DEFAULT_API_BASE_URL}
              />
              <p className="text-xs text-muted-foreground">
                Defaults to <code className="text-[11px]">{DEFAULT_API_BASE_URL}</code>. Must be a
                public HTTPS URL.
              </p>
            </div>

            <div className="flex items-center justify-between pt-2">
              <span className="text-xs text-muted-foreground">
                {cfg?.updatedAt
                  ? `Updated ${new Date(cfg.updatedAt).toLocaleString()}`
                  : "Using default message"}
              </span>
              <Button
                onClick={() => saveMutation.mutate()}
                disabled={saveMutation.isPending || !welcomeMessage.trim()}
              >
                {saveMutation.isPending ? (
                  <Loader2 className="size-4 animate-spin" />
                ) : (
                  <Save className="size-4" />
                )}
                {saveMutation.isPending ? "Saving…" : "Save Message"}
              </Button>
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Send className="size-4 text-primary" />
              Preview &amp; Send Test Message
            </CardTitle>
            <CardDescription>
              Preview how your message looks on WhatsApp and send a live test via Reawap to confirm
              your API key and linked WhatsApp number are ready.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="rounded-xl border border-emerald-500/25 bg-emerald-950/30 p-4">
              <p className="mb-2 text-[11px] font-medium tracking-wide text-emerald-400 uppercase">
                WhatsApp Message Preview
              </p>
              <div className="max-w-sm rounded-lg rounded-tl-none bg-emerald-900/60 px-3.5 py-2.5 text-sm whitespace-pre-wrap text-emerald-50 shadow-sm">
                {previewText}
              </div>
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="wa-test-phone">Test Phone Number</Label>
                <Input
                  id="wa-test-phone"
                  value={testPhone}
                  onChange={(e) => setTestPhone(e.target.value)}
                  placeholder="+256772123456 or 0772123456"
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="wa-test-name">Sample User Name</Label>
                <Input
                  id="wa-test-name"
                  value={testName}
                  onChange={(e) => setTestName(e.target.value)}
                  placeholder="Sarah"
                />
              </div>
            </div>

            <Button
              type="button"
              onClick={() => testMutation.mutate()}
              disabled={testMutation.isPending || !testPhone.trim()}
            >
              {testMutation.isPending ? (
                <Loader2 className="size-4 animate-spin" />
              ) : (
                <Send className="size-4" />
              )}
              {testMutation.isPending ? "Sending Test…" : "Send Test WhatsApp"}
            </Button>

            {testResult && (
              <div className="space-y-2 rounded-lg border border-border/70 bg-muted/40 p-3.5 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 font-medium">
                    {testResult.ok ? (
                      <>
                        <CheckCircle2 className="size-4 text-emerald-500" />
                        <span className="text-emerald-400">
                          HTTP {testResult.httpStatus} · {testResult.status}
                        </span>
                      </>
                    ) : (
                      <>
                        <XCircle className="size-4 text-destructive" />
                        <span className="text-destructive">
                          HTTP {testResult.httpStatus} · {testResult.code}
                        </span>
                      </>
                    )}
                  </div>
                  <Badge variant="secondary">{testResult.latencyMs}ms</Badge>
                </div>

                {testResult.ok ? (
                  <p className="text-foreground">
                    Recipient: <strong>{testResult.to}</strong>
                    {testResult.messageId ? ` · ID: ${testResult.messageId}` : ""}
                  </p>
                ) : (
                  <p className="text-destructive">{testResult.error}</p>
                )}
              </div>
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
