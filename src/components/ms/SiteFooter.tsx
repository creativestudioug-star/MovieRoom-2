import { Link } from "@tanstack/react-router";
import { Logo } from "./Logo";

const LINKS = [
  { to: "/app", label: "Download Android App" },
  { to: "/about", label: "About Us" },
  { to: "/contact", label: "Contact Us" },
  { to: "/plans", label: "Subscriptions" },
  { to: "/help", label: "Help & Support" },
  { to: "/terms", label: "Terms & Conditions" },
  { to: "/privacy", label: "Privacy Policy" },
] as const;

export function SiteFooter() {
  return (
    <footer className="mt-14 border-t border-border bg-surface sm:mt-20">
      <div className="mx-auto grid max-w-[1600px] gap-8 px-4 py-10 sm:gap-10 sm:py-14 md:grid-cols-[1.2fr_2fr] md:px-8">
        <div className="space-y-3 sm:space-y-4">
          <Logo />
          <p className="max-w-sm text-sm text-muted-foreground">
            Premium movies and series, streaming in Uganda and beyond. Pay easily with mobile money in UGX.
          </p>
        </div>
        <nav className="grid grid-cols-2 gap-x-4 gap-y-2 sm:grid-cols-3 sm:gap-3" aria-label="Footer navigation">
          {LINKS.map((l) => (
            <Link
              key={l.to}
              to={l.to}
              activeOptions={{ exact: true, includeSearch: false }}
              activeProps={{ className: "" }}
              className="inline-flex min-h-[36px] items-center text-sm text-muted-foreground transition-colors hover:text-foreground"
            >
              {l.label}
            </Link>
          ))}
        </nav>
      </div>
      <div className="border-t border-border px-4 py-5 text-center text-xs text-muted-foreground sm:py-6">
        © <span suppressHydrationWarning>{new Date().getFullYear()}</span> MovieStream. All rights reserved.
      </div>
    </footer>
  );
}
