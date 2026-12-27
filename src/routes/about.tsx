import { createFileRoute, Link } from "@tanstack/react-router";
import { PageHeader } from "@/components/ms/PageHeader";

export const Route = createFileRoute("/about")({
  head: () => ({
    meta: [
      { title: "About Us — MovieStream" },
      { name: "description", content: "MovieStream is a premium streaming platform built for Uganda and Africa." },
      { property: "og:title", content: "About Us — MovieStream" },
      { property: "og:description", content: "MovieStream is a premium streaming platform built for Uganda and Africa." },
    ],
  }),
  component: Page,
});

function Page() {
  return (
    <>
      <PageHeader title="About Us" subtitle="MovieStream is a premium streaming platform built for Uganda and Africa." />
      <article className="mx-auto max-w-3xl space-y-5 px-4 text-foreground/85 md:px-8 [&_h2]:mt-8 [&_h2]:text-3xl [&_h2]:text-foreground [&_a]:text-primary">
        <p>MovieStream brings premium movies and series to your phone, laptop and TV — with a special focus on African stories told by African filmmakers.</p>
        <h2>Our mission</h2>
        <p>Make great entertainment affordable and easy to pay for. That is why every plan is priced in Uganda Shillings and can be paid with MTN or Airtel Mobile Money.</p>
        <h2>Licensed content only</h2>
        <p>Every title on MovieStream is licensed or owned by the platform. We work directly with studios and independent filmmakers.</p>
        <p><Link to="/plans">See our subscriptions</Link></p>
      </article>
    </>
  );
}
