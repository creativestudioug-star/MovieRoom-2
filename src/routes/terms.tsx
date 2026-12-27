import { createFileRoute, Link } from "@tanstack/react-router";
import { PageHeader } from "@/components/ms/PageHeader";

export const Route = createFileRoute("/terms")({
  head: () => ({
    meta: [
      { title: "Terms and Conditions — MovieStream" },
      { name: "description", content: "The rules for using MovieStream." },
      { property: "og:title", content: "Terms and Conditions — MovieStream" },
      { property: "og:description", content: "The rules for using MovieStream." },
    ],
  }),
  component: Page,
});

function Page() {
  return (
    <>
      <PageHeader title="Terms and Conditions" subtitle="The rules for using MovieStream." />
      <article className="mx-auto max-w-3xl space-y-5 px-4 text-foreground/85 md:px-8 [&_h2]:mt-8 [&_h2]:text-3xl [&_h2]:text-foreground [&_a]:text-primary">
        <p>By creating an account you agree to these terms.</p>
        <h2>Subscriptions</h2>
        <p>Subscriptions give access to the library for the stated number of days from the moment payment is confirmed. Renewing early adds time to the end of your current period.</p>
        <h2>Payments</h2>
        <p>Payments are processed by MarzPay via mobile money. A subscription is only activated after the payment is confirmed by the payment provider.</p>
        <h2>Acceptable use</h2>
        <p>Content is for personal, non-commercial viewing. Recording, redistributing or sharing accounts is not allowed.</p>
        <h2>Changes</h2>
        <p>We may update these terms; continued use means you accept the latest version.</p>
      </article>
    </>
  );
}
