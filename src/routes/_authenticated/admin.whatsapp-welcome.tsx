import { createFileRoute } from "@tanstack/react-router";
import { WhatsAppWelcomeSettingsPanel } from "@/components/ms/admin/WhatsAppWelcomeSettingsPanel";

export const Route = createFileRoute("/_authenticated/admin/whatsapp-welcome")({
  head: () => ({
    meta: [{ title: "WhatsApp Welcome — Admin — MovieStream" }],
  }),
  component: AdminWhatsAppWelcomePage,
});

function AdminWhatsAppWelcomePage() {
  return <WhatsAppWelcomeSettingsPanel />;
}
