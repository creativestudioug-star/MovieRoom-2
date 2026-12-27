import { createFileRoute, Link } from "@tanstack/react-router";
import { PageHeader } from "@/components/ms/PageHeader";

export const Route = createFileRoute("/help")({
  head: () => ({
    meta: [
      { title: "Help and Support — MovieStream" },
      { name: "description", content: "Answers to common questions about MovieStream." },
      { property: "og:title", content: "Help and Support — MovieStream" },
      { property: "og:description", content: "Answers to common questions about MovieStream." },
    ],
  }),
  component: Page,
});

function Page() {
  return (
    <>
      <PageHeader title="Help and Support" subtitle="Answers to common questions about MovieStream." />
      <article className="mx-auto max-w-3xl space-y-5 px-4 text-foreground/85 md:px-8 [&_h2]:mt-8 [&_h2]:text-3xl [&_h2]:text-foreground [&_a]:text-primary">
        <h2>How do I subscribe?</h2>
        <p>Go to <Link to="/plans">Subscriptions</Link>, choose Weekly, Monthly or Yearly, enter your MTN or Airtel number and approve the prompt on your phone.</p>
        <h2>My payment is pending</h2>
        <p>Make sure you entered your PIN on the phone prompt. The checkout page updates automatically once the payment is confirmed.</p>
        <h2>Which video quality do I get?</h2>
        <p>Streams adapt to your connection automatically. You can choose 480p or 720p HD from the settings button in the player.</p>
        <h2>I forgot my password</h2>
        <p>Use <Link to="/forgot-password">Forgot password</Link> on the login page.</p>
        <h2>Still need help?</h2>
        <p><Link to="/contact">Contact us</Link>.</p>
      </article>
    </>
  );
}
