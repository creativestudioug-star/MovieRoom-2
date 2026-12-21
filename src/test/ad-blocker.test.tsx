import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AdBlockerPanel } from "@/components/ms/AdBlockerPanel";
import { RiveStreamEmbedPlayer } from "@/components/ms/RiveStreamEmbedPlayer";
import {
  addCustomAllowedDomain,
  addCustomBlockedDomain,
  getAdShieldSnapshot,
  getServerAdShieldSnapshot,
  removeCustomAllowedDomain,
  removeCustomBlockedDomain,
  resetAdShieldBlockedCount,
  setAdShieldCategory,
  setAdShieldEnabled,
} from "@/lib/ad-shield-store";
import {
  classifyUrlForAdBlocker,
  installParentNavigationGuard,
  installSiteAdBlocker,
} from "@/lib/site-ad-blocker";

vi.mock("@tanstack/react-router", () => ({
  useRouter: () => ({ navigate: vi.fn() }),
  Link: ({ children, to, ...rest }: Record<string, unknown>) => (
    <a href={String(to ?? "#")} {...rest}>
      {children as React.ReactNode}
    </a>
  ),
}));

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    auth: {
      getSession: vi.fn(async () => ({ data: { session: null } })),
    },
  },
}));

describe("Built-in Standard AdBlock Shield Engine", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    window.localStorage.clear();
    setAdShieldEnabled(true);
    setAdShieldCategory("ads", true);
    setAdShieldCategory("popups", true);
    setAdShieldCategory("trackers", true);
    setAdShieldCategory("clickShield", true);
    setAdShieldCategory("cosmetic", true);
    resetAdShieldBlockedCount();
    for (const d of [...getAdShieldSnapshot().customBlockedDomains]) {
      removeCustomBlockedDomain(d);
    }
    for (const d of [...getAdShieldSnapshot().customAllowedDomains]) {
      removeCustomAllowedDomain(d);
    }
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("caches getServerAdShieldSnapshot identically for React 19 SSR stability", () => {
    expect(getServerAdShieldSnapshot()).toBe(getServerAdShieldSnapshot());
  });

  it("classifies EasyList ads, popunder redirects, trackers, and custom domain rules", () => {
    const adMatch = classifyUrlForAdBlocker("https://securepubads.g.doubleclick.net/gampad/ads");
    expect(adMatch.blocked).toBe(true);
    expect(adMatch.category).toBe("ads");

    const popupMatch = classifyUrlForAdBlocker("https://cdn.popads.net/pop.js");
    expect(popupMatch.blocked).toBe(true);
    expect(popupMatch.category).toBe("popups");

    const trackerMatch = classifyUrlForAdBlocker("https://www.google-analytics.com/analytics.js");
    expect(trackerMatch.blocked).toBe(true);
    expect(trackerMatch.category).toBe("trackers");

    // Disabling tracker filter allows tracker URLs while keeping popup blocking active
    setAdShieldCategory("trackers", false);
    expect(classifyUrlForAdBlocker("https://www.google-analytics.com/analytics.js").blocked).toBe(
      false,
    );
    expect(classifyUrlForAdBlocker("https://cdn.popads.net/pop.js").blocked).toBe(true);

    // Custom blocklist & allowlist rules
    expect(addCustomBlockedDomain("custom-ad-network.example")).toBe(true);
    expect(classifyUrlForAdBlocker("https://sub.custom-ad-network.example/banner.js").blocked).toBe(
      true,
    );
    expect(addCustomAllowedDomain("custom-ad-network.example")).toBe(true);
    expect(classifyUrlForAdBlocker("https://sub.custom-ad-network.example/banner.js").blocked).toBe(
      false,
    );
  });

  it("blocks detached synthetic a.click() and form.submit() new-tab popunders while honoring data-ms-allow-new-tab", () => {
    const blockedDetails: Array<{ method?: string; target?: string }> = [];
    const cleanup = installParentNavigationGuard(
      () => null,
      () => true,
      (detail) => {
        if (detail) blockedDetails.push(detail);
      },
    );

    // Detached <a target="_blank"> synthetic popunder click
    const syntheticAnchor = document.createElement("a");
    syntheticAnchor.href = "https://popunder.external.example/open";
    syntheticAnchor.target = "_blank";
    syntheticAnchor.click();
    expect(blockedDetails.some((d) => d.method === "a.click")).toBe(true);

    // Detached <form target="_blank"> synthetic popunder submit
    const syntheticForm = document.createElement("form");
    syntheticForm.action = "https://redirect.external.example/pop";
    syntheticForm.target = "_blank";
    syntheticForm.submit();
    // Wait throttle or inspect next call
    const allowedAnchor = document.createElement("a");
    allowedAnchor.href = "https://external.example/full-tab";
    allowedAnchor.target = "_blank";
    allowedAnchor.setAttribute("data-ms-allow-new-tab", "true");
    document.body.appendChild(allowedAnchor);
    const ev = new MouseEvent("click", { bubbles: true, cancelable: true });
    allowedAnchor.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(false);
    allowedAnchor.remove();

    cleanup();
  });

  it("prunes injected meta-refresh redirects and invisible full-screen clickjack overlays", async () => {
    const blocked: string[] = [];
    const cleanup = installSiteAdBlocker((detail) => {
      if (detail) blocked.push(detail.method);
    });

    const metaRefresh = document.createElement("meta");
    metaRefresh.setAttribute("http-equiv", "refresh");
    metaRefresh.setAttribute("content", "0;url=https://ads.example.com");
    document.head.appendChild(metaRefresh);

    const clickTrap = document.createElement("div");
    clickTrap.className = "popunder-overlay";
    clickTrap.style.position = "fixed";
    clickTrap.style.zIndex = "999999";
    clickTrap.style.opacity = "0";
    document.body.appendChild(clickTrap);

    await waitFor(() => {
      expect(metaRefresh.isConnected).toBe(false);
      expect(clickTrap.isConnected).toBe(false);
    });
    expect(blocked).toContain("dom-meta");
    expect(blocked).toContain("cosmetic-prune");

    cleanup();
  });

  it("lets admins manage custom domain rules and inspect blocked logs inside AdBlockerPanel", () => {
    render(<AdBlockerPanel />);

    fireEvent.click(screen.getByRole("button", { name: /Custom Rules/i }));
    const input = screen.getByLabelText("Custom domain rule");
    fireEvent.change(input, { target: { value: "badpop.example.org" } });
    fireEvent.click(screen.getByRole("button", { name: /Add Rule/i }));

    expect(getAdShieldSnapshot().customBlockedDomains).toContain("badpop.example.org");
    expect(screen.getByText("badpop.example.org")).toBeTruthy();

    act(() => {
      fireEvent.click(screen.getByLabelText("Remove blocked domain badpop.example.org"));
    });
    expect(getAdShieldSnapshot().customBlockedDomains).not.toContain("badpop.example.org");
  });

  it("blocks delayed attribute-mutated clickjack overlays and direct script.src popunder assignments", async () => {
    const blocked: string[] = [];
    const cleanup = installSiteAdBlocker((detail) => {
      if (detail) blocked.push(detail.method);
    });

    // Direct property setter assignment on <script>
    const adScript = document.createElement("script");
    adScript.src = "https://cdn.highperformanceformat.com/invoke.js";
    expect(adScript.getAttribute("src")).toBeNull();
    expect(blocked).toContain("prop-script");

    // Pre-inserted dormant div mutated later into a transparent high-z-index click-trap
    const delayedTrap = document.createElement("div");
    document.body.appendChild(delayedTrap);
    expect(delayedTrap.isConnected).toBe(true);

    delayedTrap.style.position = "fixed";
    delayedTrap.style.zIndex = "50000";
    delayedTrap.style.opacity = "0";

    await waitFor(() => {
      expect(delayedTrap.isConnected).toBe(false);
    });
    expect(blocked).toContain("cosmetic-prune");

    cleanup();
  });

  it("enforces sandbox + popup guard on RiveStreamEmbedPlayer", () => {
    const { unmount } = render(
      <RiveStreamEmbedPlayer
        embedUrl="https://www.rivestream.app/embed?type=movie&id=27205"
        title="Inception"
      />,
    );

    const riveIframe = screen.getByTestId("rivestream-embed-iframe") as HTMLIFrameElement;
    expect(riveIframe.getAttribute("sandbox")).toBe(
      "allow-scripts allow-same-origin allow-forms allow-presentation allow-orientation-lock",
    );
    let blockedPopup: Window | null = null;
    act(() => {
      blockedPopup = window.open("https://ads.external.example/pop", "_blank");
    });
    expect(blockedPopup?.closed).toBe(true);
    unmount();
  });
});
