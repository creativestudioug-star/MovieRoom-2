// Standard multi-layer built-in Ad Blocker & Popup/New-Tab Shield for MovieStream.
//
// Layer 1 (`installParentNavigationGuard`): blocks popups, new-tab redirects (`window.open`,
//   external `_blank`/`_top`/`_parent` clicks, middle-click `auxclick`, synthetic detached
//   `a.click()` / `form.submit()`, and unexpected top-level navigations) while monitoring
//   focus-hijack attempts from embedded players.
// Layer 2 (`installSiteAdBlocker`): browser-standard filter list engine (EasyList Ads,
//   Popups/Popunders, EasyPrivacy Trackers, Cosmetic/Overlay Cleaner, plus user custom rules)
//   intercepting `fetch`, `XHR`, `sendBeacon`, `WebSocket`, dynamic `script`/`iframe`/`img` src
//   assignments, and DOM/overlay injections without breaking TMDB, Cinemeta, fonts,
//   or MovieStream API routes.

import {
  getAdShieldSnapshot,
  type AdBlockCategory,
  type AdShieldSnapshot,
} from "./ad-shield-store";

export interface AdBlockMatch {
  blocked: boolean;
  category: AdBlockCategory;
  rule: string;
  target: string;
}

export interface BlockedAttemptDetail {
  category: AdBlockCategory;
  method: string;
  target: string;
  rule: string;
}

// ---------------------------------------------------------------------------
// Standard Filter Lists (EasyList Core, Popups/Popunders, EasyPrivacy)
// ---------------------------------------------------------------------------

const AD_NETWORK_HOST_PATTERNS: readonly RegExp[] = [
  /(?:^|\.)doubleclick\.net$/i,
  /(?:^|\.)googlesyndication\.com$/i,
  /(?:^|\.)googleadservices\.com$/i,
  /(?:^|\.)adservice\.google\.[a-z.]+$/i,
  /(?:^|\.)adnxs\.com$/i,
  /(?:^|\.)criteo\.com$/i,
  /(?:^|\.)criteo\.net$/i,
  /(?:^|\.)pubmatic\.com$/i,
  /(?:^|\.)rubiconproject\.com$/i,
  /(?:^|\.)openx\.net$/i,
  /(?:^|\.)amazon-adsystem\.com$/i,
  /(?:^|\.)taboola\.com$/i,
  /(?:^|\.)outbrain\.com$/i,
  /(?:^|\.)mgid\.com$/i,
  /(?:^|\.)revcontent\.com$/i,
  /(?:^|\.)bidswitch\.net$/i,
  /(?:^|\.)casalemedia\.com$/i,
  /(?:^|\.)indexww\.com$/i,
  /(?:^|\.)smartadserver\.com$/i,
  /(?:^|\.)yieldmo\.com$/i,
  /(?:^|\.)33across\.com$/i,
  /(?:^|\.)teads\.tv$/i,
  /(?:^|\.)sharethrough\.com$/i,
  /(?:^|\.)adroll\.com$/i,
  /(?:^|\.)media\.net$/i,
  /(?:^|\.)sovrn\.com$/i,
  /(?:^|\.)triplelift\.com$/i,
  /(?:^|\.)spotxchange\.com$/i,
  /(?:^|\.)springserve\.com$/i,
  /(?:^|\.)connatix\.com$/i,
  /(?:^|\.)lijit\.com$/i,
  /(?:^|\.)gumgum\.com$/i,
  /(?:^|\.)zemanta\.com$/i,
  /(?:^|\.)unityads\.unity3d\.com$/i,
  /(?:^|\.)applovin\.com$/i,
  /(?:^|\.)inmobi\.com$/i,
  /(?:^|\.)vungle\.com$/i,
  /(?:^|\.)smaato\.net$/i,
  /(?:^|\.)adform\.net$/i,
  /(?:^|\.)advertising\.com$/i,
  /(?:^|\.)adtech\.de$/i,
  /(?:^|\.)adblade\.com$/i,
  /(?:^|\.)adsafeprotected\.com$/i,
  /(?:^|\.)moatads\.com$/i,
  /(?:^|\.)serving-sys\.com$/i,
  /(?:^|\.)flashtalking\.com$/i,
  /(?:^|\.)adsrvr\.org$/i,
  /(?:^|\.)turn\.com$/i,
  /(?:^|\.)contextweb\.com$/i,
  /(?:^|\.)quantserve\.com$/i,
];

const POPUP_REDIRECT_HOST_PATTERNS: readonly RegExp[] = [
  /(?:^|\.)popads\.net$/i,
  /(?:^|\.)popcash\.net$/i,
  /(?:^|\.)propellerads\.com$/i,
  /(?:^|\.)propu\.sh$/i,
  /(?:^|\.)onclickalgo\.com$/i,
  /(?:^|\.)onclickperformance\.com$/i,
  /(?:^|\.)onclickclear\.com$/i,
  /(?:^|\.)acscdn\.com$/i,
  /(?:^|\.)adsterra\.com$/i,
  /(?:^|\.)highcpmgate\.com$/i,
  /(?:^|\.)highrevenuegate\.com$/i,
  /(?:^|\.)profitablegate\.com$/i,
  /(?:^|\.)topcreativeformat\.com$/i,
  /(?:^|\.)effectivegatecpm\.com$/i,
  /(?:^|\.)exoclick\.com$/i,
  /(?:^|\.)exosrv\.com$/i,
  /(?:^|\.)realsrv\.com$/i,
  /(?:^|\.)clickadu\.com$/i,
  /(?:^|\.)hilltopads\.net$/i,
  /(?:^|\.)monetag\.com$/i,
  /(?:^|\.)admaven\.com$/i,
  /(?:^|\.)adcash\.com$/i,
  /(?:^|\.)juicyads\.com$/i,
  /(?:^|\.)trafficjunky\.net$/i,
  /(?:^|\.)trafficstars\.com$/i,
  /(?:^|\.)plugrush\.com$/i,
  /(?:^|\.)ero-advertising\.com$/i,
  /(?:^|\.)pushame\.com$/i,
  /(?:^|\.)pushnami\.com$/i,
  /(?:^|\.)richpush\.co$/i,
  /(?:^|\.)evadav\.com$/i,
  /(?:^|\.)galaksion\.com$/i,
  /(?:^|\.)kadam\.net$/i,
  /(?:^|\.)zeropark\.com$/i,
  /(?:^|\.)rollerads\.com$/i,
  /(?:^|\.)bidvertiser\.com$/i,
  /(?:^|\.)infolinks\.com$/i,
  /(?:^|\.)skimresources\.com$/i,
  /(?:^|\.)viglink\.com$/i,
  /(?:^|\.)vidprime\.top$/i,
  /(?:^|\.)adf\.ly$/i,
  /(?:^|\.)ouo\.io$/i,
  /(?:^|\.)shrinkme\.io$/i,
  /(?:^|\.)bc\.vc$/i,
  /(?:^|\.)poperblocker\.com$/i,
  /(?:^|\.)tsyndicate\.com$/i,
  /(?:^|\.)magsrv\.com$/i,
  /(?:^|\.)betteradsystem\.com$/i,
  /(?:^|\.)alwingulla\.com$/i,
  /(?:^|\.)dolohen\.com$/i,
  /(?:^|\.)inpagepush\.com$/i,
  /(?:^|\.)notifpush\.com$/i,
  /(?:^|\.)wpadmngr\.com$/i,
  /(?:^|\.)o333o\.com$/i,
  /(?:^|\.)bidgear\.com$/i,
  /(?:^|\.)highperformanceformat\.com$/i,
  /(?:^|\.)effectiveperformanceformat\.com$/i,
  /(?:^|\.)profitablegatecpm\.com$/i,
  /(?:^|\.)onclkds\.com$/i,
  /(?:^|\.)tzegilo\.com$/i,
  /(?:^|\.)a-ads\.com$/i,
  /(?:^|\.)trafficfactory\.biz$/i,
  /(?:^|\.)hilltopads\.com$/i,
  /(?:^|\.)notix\.io$/i,
  /(?:^|\.)pushwelcome\.com$/i,
  /(?:^|\.)izooto\.com$/i,
  /(?:^|\.)pubfuture\.com$/i,
  /(?:^|\.)acint\.net$/i,
  /(?:^|\.)shorte\.st$/i,
  /(?:^|\.)clk\.sh$/i,
  /(?:^|\.)bet365\.com$/i,
  /(?:^|\.)1xbet\.com$/i,
  /(?:^|\.)melbet\.com$/i,
  /(?:^|\.)22bet\.com$/i,
];

const TRACKER_HOST_PATTERNS: readonly RegExp[] = [
  /(?:^|\.)histats\.com$/i,
  /(?:^|\.)google-analytics\.com$/i,
  /(?:^|\.)googletagmanager\.com$/i,
  /(?:^|\.)hotjar\.com$/i,
  /(?:^|\.)mixpanel\.com$/i,
  /(?:^|\.)amplitude\.com$/i,
  /(?:^|\.)segment\.io$/i,
  /(?:^|\.)segment\.com$/i,
  /(?:^|\.)fullstory\.com$/i,
  /(?:^|\.)clarity\.ms$/i,
  /(?:^|\.)connect\.facebook\.net$/i,
  /(?:^|\.)scorecardresearch\.com$/i,
  /(?:^|\.)chartbeat\.com$/i,
  /(?:^|\.)newrelic\.com$/i,
  /(?:^|\.)nr-data\.net$/i,
  /(?:^|\.)mc\.yandex\.ru$/i,
  /(?:^|\.)bat\.bing\.com$/i,
  /(?:^|\.)ads-twitter\.com$/i,
  /(?:^|\.)snap\.licdn\.com$/i,
  /(?:^|\.)whos\.amung\.us$/i,
  /(?:^|\.)dtscout\.com$/i,
  /(?:^|\.)doubleverify\.com$/i,
  /(?:^|\.)demdex\.net$/i,
  /(?:^|\.)krxd\.net$/i,
  /(?:^|\.)bluekai\.com$/i,
  /(?:^|\.)rlcdn\.com$/i,
  /(?:^|\.)tapad\.com$/i,
  /(?:^|\.)matomo\.cloud$/i,
  /(?:^|\.)statcounter\.com$/i,
];

const AD_PATH_PATTERNS: readonly RegExp[] = [
  /\/pagead\//i,
  /\/ad_slot(?:[/?._-]|$)/i,
  /\/ads\.js(?:[?#]|$)/i,
  /\/prebid(?:\.min)?\.js(?:[?#]|$)/i,
  /\/gpt\.js(?:[?#]|$)/i,
  /\/ima3\.js(?:[?#]|$)/i,
  /\/pubads_impl/i,
  /\/adserver\//i,
  /\/vast(?:\.xml|\/)/i,
  /\/vpaid(?:\.js|\/)/i,
  /\/banner[_-]?ads?\//i,
  /\/show_ads\.js/i,
  /\/(?:pre|mid|post)roll(?:[/?._-]|$)/i,
];

const POPUP_PATH_PATTERNS: readonly RegExp[] = [
  /\/popunder(?:[/?._-]|$)/i,
  /\/pop(?:up|js|ad)?\.js(?:[?#]|$)/i,
  /\/pu\.js(?:[?#]|$)/i,
  /\/onclick\.js(?:[?#]|$)/i,
  /\/inpagepush/i,
  /\/anti-?adblock/i,
  /disable[-_]?devtool/i,
];

const TRACKER_PATH_PATTERNS: readonly RegExp[] = [
  /\/fbevents\.js(?:[?#]|$)/i,
  /\/gtag\/js(?:[?#]|$)/i,
  /\/analytics\.js(?:[?#]|$)/i,
  /\/pixel\.(?:gif|png|js)(?:[?#]|$)/i,
  /\/collect\?.*tid=/i,
];

const EXPLICITLY_ALLOWED_HOSTS: ReadonlySet<string> = new Set([
  "api.themoviedb.org",
  "image.tmdb.org",
  "v3-cinemeta.strem.io",
  "fonts.googleapis.com",
  "fonts.gstatic.com",
]);

export const AD_BLOCKER_FILTER_STATS = Object.freeze({
  adsRules: AD_NETWORK_HOST_PATTERNS.length + AD_PATH_PATTERNS.length,
  popupsRules: POPUP_REDIRECT_HOST_PATTERNS.length + POPUP_PATH_PATTERNS.length,
  trackersRules: TRACKER_HOST_PATTERNS.length + TRACKER_PATH_PATTERNS.length,
  totalBuiltInRules:
    AD_NETWORK_HOST_PATTERNS.length +
    AD_PATH_PATTERNS.length +
    POPUP_REDIRECT_HOST_PATTERNS.length +
    POPUP_PATH_PATTERNS.length +
    TRACKER_HOST_PATTERNS.length +
    TRACKER_PATH_PATTERNS.length,
});

type RestoreFn = () => void;

function hostMatchesRule(hostname: string, ruleDomain: string): boolean {
  const h = hostname.toLowerCase();
  const r = ruleDomain.toLowerCase();
  return h === r || h.endsWith(`.${r}`);
}

/**
 * Safely defines a replacement method on an object even when the property is a getter-only
 * accessor on a prototype (e.g. `window.fetch` or `navigator.sendBeacon` in Chromium/sandboxes).
 */
function tryDefineMethod<T extends object, K extends PropertyKey>(
  target: T,
  key: K,
  replacement: unknown,
): RestoreFn {
  let hadOwn = false;
  let prevDescriptor: PropertyDescriptor | undefined;

  try {
    hadOwn = Object.prototype.hasOwnProperty.call(target, key);
    prevDescriptor = hadOwn ? Object.getOwnPropertyDescriptor(target, key) : undefined;
    Object.defineProperty(target, key, {
      configurable: true,
      writable: true,
      value: replacement,
    });
  } catch {
    try {
      (target as Record<PropertyKey, unknown>)[key] = replacement;
    } catch {
      return () => {};
    }
  }

  return () => {
    try {
      if (hadOwn && prevDescriptor) {
        Object.defineProperty(target, key, prevDescriptor);
      } else {
        delete (target as Record<PropertyKey, unknown>)[key];
      }
    } catch {
      // Ignore cleanup errors in locked environments
    }
  };
}

function isSameOriginUrl(rawUrl: string | URL | undefined): boolean {
  if (typeof window === "undefined" || !rawUrl) return false;
  try {
    const resolved = new URL(String(rawUrl), window.location.href);
    return resolved.origin === window.location.origin;
  } catch {
    return false;
  }
}

export function isAllowlistedUrl(
  rawUrl: string,
  state?: Pick<AdShieldSnapshot, "customAllowedDomains">,
): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed) return true;
  if (/^(?:blob:|data:|about:|javascript:)/i.test(trimmed)) return true;

  try {
    const base = typeof window !== "undefined" ? window.location.href : "https://localhost";
    const parsed = new URL(trimmed, base);
    const host = parsed.hostname.toLowerCase();

    if (EXPLICITLY_ALLOWED_HOSTS.has(host)) return true;

    const customAllowed = state?.customAllowedDomains ?? getAdShieldSnapshot().customAllowedDomains;
    if (customAllowed.some((domain) => hostMatchesRule(host, domain))) {
      return true;
    }

    if (typeof window !== "undefined" && parsed.origin === window.location.origin) {
      if (parsed.pathname.startsWith("/api/") || parsed.pathname.startsWith("/_serverFn")) {
        return true;
      }
    }
  } catch {
    return false;
  }

  return false;
}

/**
 * Classifies a candidate URL against all enabled standard filter lists and user custom rules.
 */
export function classifyUrlForAdBlocker(
  rawUrl: string | null | undefined,
  overrideState?: Pick<
    AdShieldSnapshot,
    "enabled" | "categories" | "customBlockedDomains" | "customAllowedDomains"
  >,
): AdBlockMatch {
  const safeTarget = typeof rawUrl === "string" ? rawUrl.trim() : "";
  const none: AdBlockMatch = {
    blocked: false,
    category: "ads",
    rule: "",
    target: safeTarget,
  };

  if (!safeTarget) return none;
  const state = overrideState ?? getAdShieldSnapshot();
  if (!state.enabled) return none;
  if (isAllowlistedUrl(safeTarget, state)) return none;

  try {
    const base = typeof window !== "undefined" ? window.location.href : "https://localhost";
    const parsed = new URL(safeTarget, base);
    const host = parsed.hostname.toLowerCase();
    const pathWithQuery = `${parsed.pathname}${parsed.search}`;

    // 1. User custom blocked domains (always honored when shield is enabled)
    const matchedCustom = state.customBlockedDomains.find((domain) =>
      hostMatchesRule(host, domain),
    );
    if (matchedCustom) {
      return {
        blocked: true,
        category: "ads",
        rule: `Custom block rule (${matchedCustom})`,
        target: host,
      };
    }

    // 2. Popups, popunders & redirect networks
    if (state.categories.popups) {
      if (POPUP_REDIRECT_HOST_PATTERNS.some((re) => re.test(host))) {
        return {
          blocked: true,
          category: "popups",
          rule: "Popup & Redirect Filter",
          target: host,
        };
      }
      if (POPUP_PATH_PATTERNS.some((re) => re.test(parsed.pathname))) {
        return {
          blocked: true,
          category: "popups",
          rule: "Popunder Script Rule",
          target: `${host}${parsed.pathname}`,
        };
      }
    }

    // 3. Ads & banners (EasyList Core)
    if (state.categories.ads) {
      if (AD_NETWORK_HOST_PATTERNS.some((re) => re.test(host))) {
        return {
          blocked: true,
          category: "ads",
          rule: "EasyList Ad Network",
          target: host,
        };
      }
      if (AD_PATH_PATTERNS.some((re) => re.test(parsed.pathname))) {
        return {
          blocked: true,
          category: "ads",
          rule: "EasyList Ad Path",
          target: `${host}${parsed.pathname}`,
        };
      }
    }

    // 4. Trackers & analytics (EasyPrivacy)
    if (state.categories.trackers) {
      if (TRACKER_HOST_PATTERNS.some((re) => re.test(host))) {
        return {
          blocked: true,
          category: "trackers",
          rule: "EasyPrivacy Tracker",
          target: host,
        };
      }
      if (TRACKER_PATH_PATTERNS.some((re) => re.test(pathWithQuery))) {
        return {
          blocked: true,
          category: "trackers",
          rule: "EasyPrivacy Beacon",
          target: `${host}${parsed.pathname}`,
        };
      }
    }
  } catch {
    return none;
  }

  return none;
}

export function isBlockedAdOrTrackerUrl(rawUrl: string | null | undefined): boolean {
  return classifyUrlForAdBlocker(rawUrl).blocked;
}

function createClosedPopupStub(): Window {
  const noopDoc = {
    open: () => noopDoc,
    write: () => {},
    writeln: () => {},
    close: () => {},
    createElement: () => ({}),
  };
  const stub = {
    closed: true,
    opener: null,
    focus: () => {},
    blur: () => {},
    close: () => {},
    postMessage: () => {},
    document: noopDoc,
    location: {
      href: "about:blank",
      assign: () => {},
      replace: () => {},
      reload: () => {},
    },
  };
  return stub as unknown as Window;
}

function formatBlockedTarget(raw: string | URL | null | undefined, fallback: string): string {
  if (!raw) return fallback;
  const str = String(raw).trim();
  if (!str) return fallback;
  try {
    const base = typeof window !== "undefined" ? window.location.href : "https://localhost";
    const parsed = new URL(str, base);
    return parsed.hostname || str.slice(0, 100);
  } catch {
    return str.slice(0, 100);
  }
}

function isExplicitlyAllowedNewTabElement(el: Element | null): boolean {
  if (!el) return false;
  return Boolean(el.closest('[data-ms-allow-new-tab="true"]'));
}

/**
 * Layer 1: Parent-window popup, new-tab, detached synthetic anchor/form, and top-navigation
 * redirect guard. Active while an embedded player is open and AdBlock Shield is enabled.
 */
export function installParentNavigationGuard(
  getIframe: () => HTMLIFrameElement | null,
  isPlaying: () => boolean,
  onBlockedAttempt?: (detail?: BlockedAttemptDetail) => void,
): () => void {
  if (typeof window === "undefined") {
    return () => {};
  }

  const originalWindowOpen =
    typeof window.open === "function" ? window.open.bind(window) : null;
  let lastNotifyAt = 0;
  let iframeRecentlyFocusedAt = 0;

  const notifyBlocked = (detail: BlockedAttemptDetail) => {
    const now = Date.now();
    if (now - lastNotifyAt < 200) return;
    lastNotifyAt = now;
    onBlockedAttempt?.(detail);
  };

  // 1. Override window.open safely via Object.defineProperty returning a closed no-op stub
  const guardedOpen: typeof window.open = (url, target, features) => {
    const urlStr = url ? String(url) : "";
    const targetLower = (target || "").toLowerCase();
    const isNewTab = targetLower === "_blank" || targetLower === "_new" || targetLower === "";
    if (urlStr && isSameOriginUrl(urlStr) && !isNewTab && !isBlockedAdOrTrackerUrl(urlStr)) {
      return originalWindowOpen ? originalWindowOpen(url, target, features) : null;
    }
    notifyBlocked({
      category: "popups",
      method: "window.open",
      target: formatBlockedTarget(urlStr, "New tab popup"),
      rule: "Popup & New-Tab Blocker",
    });
    return createClosedPopupStub();
  };
  const restoreWindowOpen = tryDefineMethod(window, "open", guardedOpen);

  // 2. Intercept programmatic detached HTMLAnchorElement.prototype.click() popunder scripts
  const cleanups: RestoreFn[] = [restoreWindowOpen];
  if (typeof HTMLAnchorElement !== "undefined" && HTMLAnchorElement.prototype) {
    const originalAnchorClick = HTMLAnchorElement.prototype.click;
    const guardedAnchorClick = function (this: HTMLAnchorElement) {
      const href = this.getAttribute("href") || this.href || "";
      const targetAttr = (this.getAttribute("target") || this.target || "").toLowerCase();
      const isExternal = href ? !isSameOriginUrl(href) : false;
      const isBlockedUrl = href ? isBlockedAdOrTrackerUrl(href) : false;
      const isNewTabOrTop =
        targetAttr === "_blank" ||
        targetAttr === "_top" ||
        targetAttr === "_parent" ||
        targetAttr === "_new";

      if (
        !isExplicitlyAllowedNewTabElement(this) &&
        (isBlockedUrl || (isExternal && isNewTabOrTop) || (!this.isConnected && isExternal))
      ) {
        notifyBlocked({
          category: "popups",
          method: "a.click",
          target: formatBlockedTarget(href, "Detached ad link"),
          rule: "Synthetic New-Tab Link Guard",
        });
        return;
      }
      return originalAnchorClick.call(this);
    };
    cleanups.push(tryDefineMethod(HTMLAnchorElement.prototype, "click", guardedAnchorClick));
  }

  // 3. Intercept programmatic detached HTMLFormElement.prototype.submit() popunder scripts
  if (typeof HTMLFormElement !== "undefined" && HTMLFormElement.prototype) {
    const originalFormSubmit = HTMLFormElement.prototype.submit;
    const guardedFormSubmit = function (this: HTMLFormElement) {
      const action = this.getAttribute("action") || this.action || "";
      const targetAttr = (this.getAttribute("target") || this.target || "").toLowerCase();
      const isExternal = action ? !isSameOriginUrl(action) : false;
      const isNewTabOrTop =
        targetAttr === "_blank" || targetAttr === "_top" || targetAttr === "_parent";
      if ((isExternal && isNewTabOrTop) || (action && isBlockedAdOrTrackerUrl(action))) {
        notifyBlocked({
          category: "popups",
          method: "form.submit",
          target: formatBlockedTarget(action, "External form popup"),
          rule: "Synthetic Form Popup Guard",
        });
        return;
      }
      return originalFormSubmit.call(this);
    };
    cleanups.push(tryDefineMethod(HTMLFormElement.prototype, "submit", guardedFormSubmit));
  }

  // 4. Capture-phase click & auxclick (middle-click) listener blocking external _blank/_top anchors
  const handleDocumentAnchorEvent = (event: MouseEvent) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const anchor = target.closest("a[href]") as HTMLAnchorElement | null;
    if (!anchor) return;
    if (isExplicitlyAllowedNewTabElement(anchor)) return;

    const href = anchor.getAttribute("href");
    if (!href) return;
    const isExternal = !isSameOriginUrl(href);
    const targetAttr = (anchor.getAttribute("target") || "").toLowerCase();
    const blockedMatch = classifyUrlForAdBlocker(href);

    if (
      blockedMatch.blocked ||
      (isExternal &&
        (targetAttr === "_blank" ||
          targetAttr === "_top" ||
          targetAttr === "_parent" ||
          event.type === "auxclick"))
    ) {
      event.preventDefault();
      event.stopPropagation();
      notifyBlocked({
        category: blockedMatch.blocked ? blockedMatch.category : "popups",
        method: event.type === "auxclick" ? "auxclick" : "link.click",
        target: formatBlockedTarget(href, "External tab link"),
        rule: blockedMatch.blocked ? blockedMatch.rule : "External New-Tab Blocker",
      });
    }
  };

  // 5. Capture-phase submit listener blocking external _blank/_top form submissions
  const handleDocumentSubmit = (event: SubmitEvent) => {
    const target = event.target;
    if (!(target instanceof HTMLFormElement)) return;
    const action = target.getAttribute("action") || "";
    const targetAttr = (target.getAttribute("target") || "").toLowerCase();
    const isExternal = action ? !isSameOriginUrl(action) : false;
    if (
      (isExternal &&
        (targetAttr === "_blank" || targetAttr === "_top" || targetAttr === "_parent")) ||
      (action && isBlockedAdOrTrackerUrl(action))
    ) {
      event.preventDefault();
      event.stopPropagation();
      notifyBlocked({
        category: "popups",
        method: "form.submit",
        target: formatBlockedTarget(action, "External form redirect"),
        rule: "External Form Redirect Blocker",
      });
    }
  };

  // 6. Track iframe focus & detect cross-origin popunder focus steals / tab hijacks
  const reclaimIframeFocusIfShielded = () => {
    const state = getAdShieldSnapshot();
    if (!state.enabled || !state.categories.clickShield) return;
    const iframe = getIframe();
    if (iframe && document.activeElement === iframe) {
      try {
        iframe.blur();
        window.focus();
      } catch {
        // Ignore browser focus restriction
      }
    }
  };

  const handleWindowBlur = () => {
    const iframe = getIframe();
    if (!iframe) return;
    if (document.activeElement === iframe) {
      iframeRecentlyFocusedAt = Date.now();
      reclaimIframeFocusIfShielded();
    }
  };

  const handleVisibilityChange = () => {
    if (document.visibilityState !== "hidden") {
      reclaimIframeFocusIfShielded();
      return;
    }
    const recentlyInteractedWithIframe = Date.now() - iframeRecentlyFocusedAt < 1_800;
    if (recentlyInteractedWithIframe) {
      notifyBlocked({
        category: "popups",
        method: "iframe-popunder",
        target: "Cross-origin player tab attempt detected",
        rule: "Focus-Steal Popunder Monitor",
      });
      try {
        window.focus();
      } catch {
        // Ignore browser focus restriction
      }
    }
  };

  const handleBeforeUnload = (event: BeforeUnloadEvent) => {
    const interactedRecently = Date.now() - iframeRecentlyFocusedAt < 5_000;
    if (isPlaying() || interactedRecently) {
      notifyBlocked({
        category: "popups",
        method: "beforeunload",
        target: "Top-level redirect attempt",
        rule: "Top-Navigation Redirect Guard",
      });
      event.preventDefault();
      event.returnValue = "";
    }
  };

  const focusGuardTimer = window.setInterval(() => {
    if (document.hidden) return;
    reclaimIframeFocusIfShielded();
  }, 2_000);

  document.addEventListener("click", handleDocumentAnchorEvent, true);
  document.addEventListener("auxclick", handleDocumentAnchorEvent, true);
  document.addEventListener("submit", handleDocumentSubmit, true);
  window.addEventListener("blur", handleWindowBlur);
  document.addEventListener("visibilitychange", handleVisibilityChange);
  window.addEventListener("beforeunload", handleBeforeUnload);

  return () => {
    window.clearInterval(focusGuardTimer);
    for (let i = cleanups.length - 1; i >= 0; i -= 1) {
      cleanups[i]?.();
    }
    document.removeEventListener("click", handleDocumentAnchorEvent, true);
    document.removeEventListener("auxclick", handleDocumentAnchorEvent, true);
    document.removeEventListener("submit", handleDocumentSubmit, true);
    window.removeEventListener("blur", handleWindowBlur);
    document.removeEventListener("visibilitychange", handleVisibilityChange);
    window.removeEventListener("beforeunload", handleBeforeUnload);
  };
}

function extractFetchUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  if (typeof Request !== "undefined" && input instanceof Request) return input.url;
  if (input && typeof input === "object" && "url" in input && typeof input.url === "string") {
    return input.url;
  }
  return "";
}

const COSMETIC_AD_CLASS_OR_ID_RE =
  /(?:^|[\s_-])(?:popunder|pop-overlay|pop-backdrop|pop-layer|ad-overlay|ad-modal|ad-backdrop|ad-layer|ad-banner|adsbox|ad-container|sponsored-overlay|click-hijack|vast-ad|preroll-ad|midroll-ad)(?:$|[\s_-])/i;

function isSuspiciousClickjackOverlay(el: Element): boolean {
  if (!(el instanceof HTMLElement)) return false;
  if (
    el.hasAttribute("data-ms-ui") ||
    el.hasAttribute("data-radix-portal") ||
    el.hasAttribute("data-sonner-toaster") ||
    el.closest("[data-ms-ui], [data-radix-portal], [data-sonner-toaster]")
  ) {
    return false;
  }

  const tag = el.tagName.toUpperCase();
  if (tag !== "DIV" && tag !== "A" && tag !== "SPAN") return false;

  const idAndClass = `${el.id || ""} ${typeof el.className === "string" ? el.className : ""}`;
  if (idAndClass.trim() && COSMETIC_AD_CLASS_OR_ID_RE.test(idAndClass)) {
    return true;
  }

  // Detect invisible / transparent click-trap overlays injected dynamically (inline style)
  const stylePos = el.style.position;
  const zIndex = Number.parseInt(el.style.zIndex || "0", 10);
  const opacity = el.style.opacity;
  const isEmpty = el.childElementCount === 0 && (el.textContent?.trim().length ?? 0) === 0;
  const isTransparent =
    opacity === "0" ||
    el.style.background === "transparent" ||
    el.style.backgroundColor === "transparent" ||
    (!el.style.background && !el.style.backgroundColor);

  if ((stylePos === "fixed" || stylePos === "absolute") && isEmpty) {
    if (zIndex >= 9_999 && isTransparent) {
      return true;
    }
    if (tag === "A" && zIndex >= 999) {
      const href = el.getAttribute("href") || "";
      if (href && (!isSameOriginUrl(href) || isBlockedAdOrTrackerUrl(href))) {
        return true;
      }
    }
  }

  return false;
}

function inspectAndPruneAdNode(
  node: Node,
  onBlocked: (detail: BlockedAttemptDetail) => void,
  includeDescendants = true,
): void {
  if (!(node instanceof Element)) return;
  const state = getAdShieldSnapshot();
  if (!state.enabled) return;

  const checkElement = (el: Element) => {
    if (!el.isConnected) return;
    if (el.hasAttribute("data-ms-ad-blocked")) {
      el.remove();
      return;
    }
    const elTag = el.tagName.toUpperCase();

    // Block malicious <meta http-equiv="refresh"> redirects
    if (elTag === "META" && state.categories.popups) {
      const equiv = (el.getAttribute("http-equiv") || "").toLowerCase();
      if (equiv === "refresh") {
        el.remove();
        onBlocked({
          category: "popups",
          method: "dom-meta",
          target: el.getAttribute("content") || "meta refresh redirect",
          rule: "Meta-Refresh Redirect Blocker",
        });
        return;
      }
    }

    if (
      elTag === "SCRIPT" ||
      elTag === "IFRAME" ||
      elTag === "IMG" ||
      elTag === "LINK" ||
      elTag === "OBJECT" ||
      elTag === "EMBED"
    ) {
      const candidateUrl =
        el.getAttribute("src") ||
        el.getAttribute("href") ||
        el.getAttribute("data-src") ||
        el.getAttribute("data") ||
        "";
      if (candidateUrl) {
        const match = classifyUrlForAdBlocker(candidateUrl, state);
        if (match.blocked) {
          el.remove();
          onBlocked({
            category: match.category,
            method: `dom-${elTag.toLowerCase()}`,
            target: match.target,
            rule: match.rule,
          });
          return;
        }
      }
    }

    if (state.categories.cosmetic && isSuspiciousClickjackOverlay(el)) {
      el.remove();
      onBlocked({
        category: "cosmetic",
        method: "cosmetic-prune",
        target: el.id || (typeof el.className === "string" && el.className) || "Injected ad overlay",
        rule: "Cosmetic & Clickjack Overlay Cleaner",
      });
    }
  };

  checkElement(node);
  if (includeDescendants && node.childElementCount > 0) {
    node.querySelectorAll("script, iframe, img, link, object, embed, meta, div, a, span").forEach(checkElement);
  }
}

/**
 * Layer 2: Browser-standard origin Ad Blocker mounted at app root.
 * Intercepts ad/popunder/tracker requests across `window.fetch`, `navigator.sendBeacon`,
 * `XMLHttpRequest`, `WebSocket`, dynamic `script`/`iframe`/`img` src writes, and host DOM
 * injections without interfering with player playback, TMDB, Cinemeta, Google Fonts, or `/api/*`.
 */
export function installSiteAdBlocker(
  onBlockedAttempt?: (detail?: BlockedAttemptDetail) => void,
): () => void {
  if (typeof window === "undefined") {
    return () => {};
  }

  const notifyBlocked = (detail: BlockedAttemptDetail) => {
    onBlockedAttempt?.(detail);
  };

  const cleanups: RestoreFn[] = [];

  // 1. Wrap window.fetch using tryDefineMethod (handles getter-only accessors safely)
  if (typeof window.fetch === "function") {
    const originalFetch = window.fetch.bind(window);
    const guardedFetch: typeof window.fetch = (input, init) => {
      const url = extractFetchUrl(input);
      const match = classifyUrlForAdBlocker(url);
      if (match.blocked) {
        notifyBlocked({
          category: match.category,
          method: "fetch",
          target: match.target,
          rule: match.rule,
        });
        // CRITICAL: Fetch spec forbids any non-null body with HTTP 204
        return Promise.resolve(new Response(null, { status: 204, statusText: "Blocked" }));
      }
      return originalFetch(input, init);
    };
    cleanups.push(tryDefineMethod(window, "fetch", guardedFetch));
  }

  // 2. Wrap navigator.sendBeacon safely
  if (typeof navigator !== "undefined" && typeof navigator.sendBeacon === "function") {
    const originalSendBeacon = navigator.sendBeacon.bind(navigator);
    const guardedSendBeacon: typeof navigator.sendBeacon = (url, data) => {
      const urlStr = typeof url === "string" ? url : url.toString();
      const match = classifyUrlForAdBlocker(urlStr);
      if (match.blocked) {
        notifyBlocked({
          category: match.category,
          method: "sendBeacon",
          target: match.target,
          rule: match.rule,
        });
        return true;
      }
      return originalSendBeacon(url, data);
    };
    cleanups.push(tryDefineMethod(navigator, "sendBeacon", guardedSendBeacon));
  }

  // 3. Wrap XMLHttpRequest.prototype.open & send safely
  if (typeof XMLHttpRequest !== "undefined" && XMLHttpRequest.prototype) {
    const originalXhrOpen = XMLHttpRequest.prototype.open;
    const originalXhrSend = XMLHttpRequest.prototype.send;
    const blockedXhrs = new WeakSet<XMLHttpRequest>();

    const guardedOpen = function (
      this: XMLHttpRequest,
      method: string,
      url: string | URL,
      async?: boolean,
      username?: string | null,
      password?: string | null,
    ) {
      const urlStr = typeof url === "string" ? url : url.toString();
      const match = classifyUrlForAdBlocker(urlStr);
      if (match.blocked) {
        blockedXhrs.add(this);
        notifyBlocked({
          category: match.category,
          method: "xhr",
          target: match.target,
          rule: match.rule,
        });
        return;
      }
      blockedXhrs.delete(this);
      return originalXhrOpen.call(
        this,
        method,
        url,
        async !== undefined ? async : true,
        username ?? null,
        password ?? null,
      );
    };

    const guardedSend = function (
      this: XMLHttpRequest,
      body?: Document | XMLHttpRequestBodyInit | null,
    ) {
      if (blockedXhrs.has(this)) {
        blockedXhrs.delete(this);
        return;
      }
      return originalXhrSend.call(this, body);
    };

    cleanups.push(tryDefineMethod(XMLHttpRequest.prototype, "open", guardedOpen));
    cleanups.push(tryDefineMethod(XMLHttpRequest.prototype, "send", guardedSend));
  }

  // 4. Intercept Element.prototype.setAttribute for ad script/iframe/img/link URLs before load
  if (typeof Element !== "undefined" && Element.prototype) {
    const originalSetAttribute = Element.prototype.setAttribute;
    const guardedSetAttribute = function (this: Element, name: string, value: string) {
      const attrLower = name.toLowerCase();
      if (attrLower === "src" || attrLower === "href" || attrLower === "data-src") {
        const tag = this.tagName.toUpperCase();
        if (tag === "SCRIPT" || tag === "IFRAME" || tag === "IMG" || tag === "LINK") {
          const match = classifyUrlForAdBlocker(value);
          if (match.blocked) {
            notifyBlocked({
              category: match.category,
              method: `attr-${tag.toLowerCase()}`,
              target: match.target,
              rule: match.rule,
            });
            return;
          }
        }
      }
      return originalSetAttribute.call(this, name, value);
    };
    cleanups.push(tryDefineMethod(Element.prototype, "setAttribute", guardedSetAttribute));
  }

  // 4b. Intercept direct .src property assignments on <script> and <iframe> before requests fire
  const interceptSrcSetter = (
    proto: object | undefined,
    methodName: string,
  ): RestoreFn | null => {
    if (!proto) return null;
    try {
      const desc = Object.getOwnPropertyDescriptor(proto, "src");
      if (!desc || !desc.set || desc.configurable === false) return null;
      const originalSet = desc.set;
      Object.defineProperty(proto, "src", {
        ...desc,
        set(this: Element, value: string) {
          const match = classifyUrlForAdBlocker(typeof value === "string" ? value : String(value ?? ""));
          if (match.blocked) {
            this.setAttribute("data-ms-ad-blocked", "true");
            if (this.isConnected) {
              this.remove();
            }
            notifyBlocked({
              category: match.category,
              method: methodName,
              target: match.target,
              rule: match.rule,
            });
            return;
          }
          originalSet.call(this, value);
        },
      });
      return () => {
        try {
          Object.defineProperty(proto, "src", desc);
        } catch {
          // Ignore locked prototypes
        }
      };
    } catch {
      return null;
    }
  };

  if (typeof HTMLScriptElement !== "undefined") {
    const restoreScriptSrc = interceptSrcSetter(HTMLScriptElement.prototype, "prop-script");
    if (restoreScriptSrc) cleanups.push(restoreScriptSrc);
  }
  if (typeof HTMLIFrameElement !== "undefined") {
    const restoreIframeSrc = interceptSrcSetter(HTMLIFrameElement.prototype, "prop-iframe");
    if (restoreIframeSrc) cleanups.push(restoreIframeSrc);
  }

  // 4c. Global window.open guard for known ad/popup URLs (complements player-level strict guard)
  if (typeof window.open === "function") {
    const originalWindowOpen = window.open.bind(window);
    const guardedSiteOpen: typeof window.open = (url, target, features) => {
      const urlStr = url ? String(url) : "";
      const state = getAdShieldSnapshot();
      if (state.enabled && state.categories.popups && urlStr) {
        const match = classifyUrlForAdBlocker(urlStr, state);
        if (match.blocked) {
          notifyBlocked({
            category: "popups",
            method: "window.open",
            target: match.target,
            rule: match.rule,
          });
          return createClosedPopupStub();
        }
      }
      return originalWindowOpen(url, target, features);
    };
    cleanups.push(tryDefineMethod(window, "open", guardedSiteOpen));
  }

  // 5. Intercept WebSocket connections to blocked ad/popunder domains
  if (typeof window.WebSocket === "function") {
    const OriginalWebSocket = window.WebSocket;
    const GuardedWebSocket = function (
      this: WebSocket,
      url: string | URL,
      protocols?: string | string[],
    ) {
      const urlStr = typeof url === "string" ? url : url.toString();
      const httpEquiv = urlStr.replace(/^ws(s?):\/\//i, "http$1://");
      const match = classifyUrlForAdBlocker(httpEquiv);
      if (match.blocked) {
        notifyBlocked({
          category: match.category,
          method: "websocket",
          target: match.target,
          rule: match.rule,
        });
        // Return a harmless closed-like stub to avoid crashing ad scripts
        return {
          readyState: 3,
          url: urlStr,
          close: () => {},
          send: () => {},
          addEventListener: () => {},
          removeEventListener: () => {},
        } as unknown as WebSocket;
      }
      return protocols !== undefined
        ? new OriginalWebSocket(url, protocols)
        : new OriginalWebSocket(url);
    } as unknown as typeof WebSocket;

    try {
      GuardedWebSocket.prototype = OriginalWebSocket.prototype;
      Object.defineProperty(GuardedWebSocket, "CONNECTING", { value: 0 });
      Object.defineProperty(GuardedWebSocket, "OPEN", { value: 1 });
      Object.defineProperty(GuardedWebSocket, "CLOSING", { value: 2 });
      Object.defineProperty(GuardedWebSocket, "CLOSED", { value: 3 });
      cleanups.push(tryDefineMethod(window, "WebSocket", GuardedWebSocket));
    } catch {
      // Skip WebSocket patch if non-configurable
    }
  }

  // 6. Persistent MutationObserver (childList + attribute flips) & periodic sweep for delayed ad overlays
  const sweepDocumentForDelayedAds = () => {
    if (typeof document === "undefined" || document.hidden) return;
    const state = getAdShieldSnapshot();
    if (!state.enabled) return;
    document
      .querySelectorAll(
        "meta[http-equiv='refresh' i], script[src], iframe[src], div[style], a[style], span[style]",
      )
      .forEach((el) => inspectAndPruneAdNode(el, notifyBlocked, false));
  };

  let observer: MutationObserver | null = null;
  if (
    typeof MutationObserver !== "undefined" &&
    typeof document !== "undefined" &&
    document.documentElement
  ) {
    observer = new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        if (mutation.type === "attributes") {
          inspectAndPruneAdNode(mutation.target, notifyBlocked, false);
        } else {
          mutation.addedNodes.forEach((added) => {
            inspectAndPruneAdNode(added, notifyBlocked, true);
          });
        }
      }
    });
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["src", "href", "data-src", "style", "class", "id"],
    });
  }

  sweepDocumentForDelayedAds();
  const periodicSweepTimer = window.setInterval(sweepDocumentForDelayedAds, 3_500);

  return () => {
    window.clearInterval(periodicSweepTimer);
    if (observer) {
      observer.disconnect();
      observer = null;
    }
    for (let i = cleanups.length - 1; i >= 0; i -= 1) {
      cleanups[i]?.();
    }
  };
}
