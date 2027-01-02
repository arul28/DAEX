export const MARKETING_ANALYTICS_EVENTS = {
  APP_OPENED: "ade_marketing_app_opened",
  SCREEN_VIEWED: "ade_marketing_screen_viewed",
  CTA_CLICKED: "ade_marketing_cta_clicked",
  FEATURE_USED: "ade_marketing_feature_used",
  SECTION_VIEWED: "ade_marketing_section_viewed",
  LINK_CLICKED: "ade_marketing_link_clicked",
  DEMO_USED: "ade_marketing_demo_used",
  PROMPT_BOX: "ade_marketing_prompt_box",
  PAGE_LEFT: "ade_marketing_page_left",
  ERROR: "ade_marketing_error",
  ANALYTICS_BUDGET: "ade_marketing_analytics_budget",
} as const;

export type MarketingAnalyticsEvent =
  (typeof MARKETING_ANALYTICS_EVENTS)[keyof typeof MARKETING_ANALYTICS_EVENTS];

export const MARKETING_SCREENS = {
  HOME: "home",
  DOWNLOAD: "download",
  OPEN_LINK: "open_link",
  PAIR: "pair",
  /** `/ios`: the iPhone app, from the App Store or as DAEX Beta on TestFlight. */
  IOS: "ios",
  /** `/invite/<code>`: the code is never part of the screen or the page address. */
  INVITE: "invite",
  /** `/pricing`: ADE Cloud's plans. */
  PRICING: "pricing",
  PRIVACY: "privacy",
  SECURITY: "security",
  TERMS: "terms",
  /** The product pages the header's Product menu opens. */
  PRODUCT_FREE: "product_free",
  PRODUCT_DESKTOP: "product_desktop",
  PRODUCT_WEB: "product_web",
  PRODUCT_CLOUD: "product_cloud",
  PRODUCT_IOS_APPS: "product_ios_apps",
  PRODUCT_MODELS: "product_models",
  PRODUCT_SCOUTS: "product_scouts",
  PRODUCT_TESTING: "product_testing",
  PRODUCT_PRS: "product_prs",
  PRODUCT_UPSTREAM: "product_upstream",
  NOT_FOUND: "not_found",
} as const;

export type MarketingScreen = (typeof MARKETING_SCREENS)[keyof typeof MARKETING_SCREENS];

/**
 * Pages reached from a shared link (`/open`, `/pair`, `/invite/<code>`), not
 * a visit to the site. Link scanners and unfurlers load these by the
 * thousand, so they send `ade_marketing_screen_viewed` only, never
 * `ade_marketing_app_opened`.
 */
const LINK_SCREENS: ReadonlySet<MarketingScreen> = new Set([
  MARKETING_SCREENS.OPEN_LINK,
  MARKETING_SCREENS.PAIR,
  MARKETING_SCREENS.INVITE,
]);

export function isMarketingLinkScreen(screen: MarketingScreen): boolean {
  return LINK_SCREENS.has(screen);
}

export const MARKETING_FEATURES = {
  // Mac and Windows have no feature label of their own: their buttons open the
  // install dialog, which reports INSTALL_DIALOG_* below.
  DOWNLOAD_IOS: "download_ios",
  OPEN_WEB_CLIENT: "open_web_client",
  VIEW_DOCS: "view_docs",
  VIEW_GITHUB: "view_github",
  VIEW_RELEASES: "view_releases",
  VIEW_DOWNLOAD_PAGE: "view_download_page",
  VIEW_FEATURES: "view_features",
  GET_STARTED: "get_started",
  OPEN_IN_DESKTOP: "open_in_desktop",
  PAIR_IN_WEB_CLIENT: "pair_in_web_client",
  // The invite page (`/invite/<code>`): "Open in ADE", and copying the code.
  OPEN_INVITE_IN_ADE: "open_invite_in_ade",
  COPY_INVITE_CODE: "copy_invite_code",
  // ADE Cloud's prices: the links to `/pricing` (header, footer, home page).
  VIEW_PRICING: "view_pricing",
  // The home hero's "New: ADE Cloud" link, which scrolls to the cloud section.
  VIEW_ADE_CLOUD: "view_ade_cloud",
  // `/pricing`'s plan finder: the visitor's first change to one of its
  // controls (sent once per page view; the inputs themselves are not sent).
  USE_PLAN_FINDER: "use_plan_finder",
  // The "With ads / No ads" control (`/pricing`, the home page's cloud section):
  // the visitor's first switch to each side, once per visit.
  CHOOSE_NO_ADS_PRICES: "choose_no_ads_prices",
  CHOOSE_AD_PRICES: "choose_ad_prices",
  // The home feature wall's "See every feature" button.
  VIEW_ALL_FEATURES: "view_all_features",
  // `/upstream`: a maintainer's steps. The project itself is never sent.
  UPSTREAM_CREATE_RULES: "upstream_create_rules",
  UPSTREAM_SUBMIT_PROJECT: "upstream_submit_project",
  // Install dialog. The dialog captures its own open event so every trigger
  // (hero, back cover, header, footer) reports the same feature regardless of
  // which CTA label it also carries.
  INSTALL_DIALOG_MAC: "install_dialog_mac",
  INSTALL_DIALOG_WINDOWS: "install_dialog_windows",
  INSTALL_DIALOG_LINUX: "install_dialog_linux",
  // A phone's Download button opens the phone dialog instead (DAEX runs on a
  // computer): the iPhone app and the web app, or on Android the web app and
  // copying this page's link to open on a computer.
  PHONE_DIALOG_IOS: "phone_dialog_ios",
  PHONE_DIALOG_ANDROID: "phone_dialog_android",
  COPY_SITE_LINK: "copy_site_link",
  COPY_INSTALL_COMMAND_MAC: "copy_install_command_mac",
  COPY_INSTALL_COMMAND_WINDOWS: "copy_install_command_windows",
  COPY_INSTALL_COMMAND_LINUX: "copy_install_command_linux",
  COPY_BREW_COMMAND: "copy_brew_command",
  DEMO_GRID_VIEW: "demo_grid_view",
  DEMO_SUBAGENTS: "demo_subagents",
  DEMO_AUTO_CREATE_WORKTREES: "demo_auto_create_worktrees",
  DEMO_PR_FROM_CHAT: "demo_pr_from_chat",
  DEMO_BROWSER: "demo_browser",
  DEMO_REMOTE_RUNTIMES: "demo_remote_runtimes",
  DEMO_LINEAR: "demo_linear",
} as const;

export type MarketingFeature = (typeof MARKETING_FEATURES)[keyof typeof MARKETING_FEATURES];

export const MARKETING_CTA_LABELS = {
  // The home page's primary button (hero and the last screen): "Get a free
  // cloud computer for your agents", straight to sign-up in the web app.
  CLOUD_SIGNUP: "cloud_signup",
  // Triggers that open the install dialog.
  DOWNLOAD_MAC: "download_for_mac",
  DOWNLOAD_WINDOWS: "download_for_windows",
  DOWNLOAD_LINUX: "download_for_linux",
  DOWNLOAD_IOS: "download_for_ios",
  // `/ios`: the App Store (the stable app), or DAEX Beta on TestFlight.
  DOWNLOAD_IOS_APP_STORE: "download_ios_app_store",
  JOIN_IOS_BETA: "join_ios_beta",
  // The Download button on a phone, which opens the phone dialog.
  DOWNLOAD_ON_IPHONE: "download_on_iphone",
  DOWNLOAD_ON_ANDROID: "download_on_android",
  // Direct-download buttons inside the install dialog. Architecture is always
  // an explicit visitor choice, never sniffed, so each one is its own label.
  DOWNLOAD_MAC_ARM64: "download_mac_arm64",
  DOWNLOAD_MAC_X64: "download_mac_x64",
  DOWNLOAD_WINDOWS_X64: "download_windows_x64",
  DOWNLOAD_LINUX_X64_APPIMAGE: "download_linux_x64_appimage",
  DOWNLOAD_LINUX_ARM64_APPIMAGE: "download_linux_arm64_appimage",
  DOWNLOAD_LINUX_X64_DEB: "download_linux_x64_deb",
  DOWNLOAD_LINUX_ARM64_DEB: "download_linux_arm64_deb",
  GET_STARTED_FREE: "get_started_free",
  OPEN_WEB_CLIENT: "open_web_client",
  // `/pricing`: a plan card's button. Every plan starts the same way (get
  // ADE, then pick the plan in Settings), so the label names the plan.
  CHOOSE_PLAN_FREE: "choose_plan_free",
  CHOOSE_PLAN_PLUS: "choose_plan_plus",
  CHOOSE_PLAN_PRO: "choose_plan_pro",
  CHOOSE_PLAN_MAX: "choose_plan_max",
  // The home hero on a phone, which cannot run the desktop app: keep the
  // download link for a computer (copy it, or email it to yourself).
  COPY_DESKTOP_LINK: "copy_desktop_link",
  EMAIL_DESKTOP_LINK: "email_desktop_link",
  // The hero's "New: iOS apps with no Mac" pill.
  IOS_SPOTLIGHT: "ios_spotlight",
  // A link to `/pricing` that is a call to action (the home page's last band).
  VIEW_PRICING: "view_pricing",
  // `/upstream`: to the open issues, one issue in the web app, any free issue, and the form for a project.
  UPSTREAM_SEE_ISSUES: "upstream_see_issues",
  UPSTREAM_START_ISSUE: "upstream_start_issue",
  UPSTREAM_RANDOM_ISSUE: "upstream_random_issue",
  UPSTREAM_ADD_PROJECT: "upstream_add_project",
} as const;

export type MarketingCtaLabel = (typeof MARKETING_CTA_LABELS)[keyof typeof MARKETING_CTA_LABELS];

export const MARKETING_CTA_POSITIONS = {
  HERO: "hero",
  NAVBAR: "navbar",
  FOOTER: "footer",
  DOWNLOAD_PAGE: "download_page",
  INSTALL_DIALOG: "install_dialog",
  // The phone dialog's choices (the iPhone app, the web app).
  PHONE_DIALOG: "phone_dialog",
  INVITE_PAGE: "invite_page",
  PAIR_PAGE: "pair_page",
  IOS_PAGE: "ios_page",
  PRICING_PAGE: "pricing_page",
  // The ADE Cloud section of the home page: its four plan tiles.
  HOME_CLOUD: "home_cloud",
  // `/pricing`'s plan finder: the button under the plan it suggests.
  PLAN_FINDER: "plan_finder",
  // The home page's last band ("Free on your machines. Free in the cloud.").
  HOME_FINAL: "home_final",
  // A product page (/cloud, /scouts, ...): its header and its last band. The page view names the page.
  PRODUCT_PAGE: "product_page",
  // The bar that shows an ad's promo code (`PromoCodeBar`); the code itself is never sent.
  PROMO_BAR: "promo_bar",
} as const;

export type MarketingCtaPosition =
  (typeof MARKETING_CTA_POSITIONS)[keyof typeof MARKETING_CTA_POSITIONS];

export const MARKETING_ERROR_KINDS = {
  WINDOW_ERROR: "window_error",
  UNHANDLED_REJECTION: "unhandled_rejection",
} as const;

export type MarketingErrorKind = (typeof MARKETING_ERROR_KINDS)[keyof typeof MARKETING_ERROR_KINDS];

/** The home page's sections, marked with `data-ade-analytics-section`. Other pages report scroll depth only. */
export const MARKETING_SECTIONS = {
  HERO: "hero",
  MACHINES: "machines",
  CLOUD: "cloud",
  IOS: "ios",
  SCOUTS: "scouts",
  PRS: "prs",
  FEATURES: "features",
  PRICING: "pricing",
  FINAL: "final",
} as const;

export type MarketingSection = (typeof MARKETING_SECTIONS)[keyof typeof MARKETING_SECTIONS];

/** The live demo's tabs (the desktop app's routes). The rest of its address is never sent. */
export const MARKETING_DEMO_TABS = ["work", "lanes", "files", "prs", "automations", "history", "settings"] as const;

export type MarketingDemoTab = (typeof MARKETING_DEMO_TABS)[number];

/** The pages with the prompt box in their hero (`HeroPrompt.tsx`). */
export type MarketingPromptScreen = Extract<MarketingScreen, "home" | "product_free" | "product_cloud" | "product_ios_apps">;

/**
 * One step in the prompt box. Never the prompt: only how long it is, and the
 * model, computer and sign-in picked from DAEX's own short lists.
 */
export type MarketingPromptStep = {
  action: "started" | "model_chosen" | "computer_chosen" | "submitted" | "sign_in_seen" | "sign_in_closed" | "sign_in_chosen" | "handed_off";
  /** A free model's alias; "none" where the visitor's country has no free models, or while that is not known. */
  model: string;
  /** "none" while the account server has not said which computers it offers. */
  computer: "linux" | "mac" | "none";
  promptLength: number;
  /** `signed_in`: DAEX Web already had this browser signed in. `web_card`: the popup could not load, so DAEX Web asks. */
  signIn?: "google" | "github" | "apple" | "email" | "signed_in" | "web_card";
};

/** A prompt's length as a range, so the exact length never leaves the page. */
export function promptLengthRange(length: number): string {
  if (length === 0) return "0";
  if (length <= 50) return "1_50";
  if (length <= 200) return "51_200";
  return length <= 1000 ? "201_1000" : "over_1000";
}

export type MarketingLinkDestination = MarketingScreen | "same_page" | "web_app" | "github" | "docs" | "external" | "button";

/** What the visitor did on one page view. Counts only, rounded to whole numbers. */
export type MarketingPageEngagement = {
  /** One random id per page view: a page can report more than once, and its highest report is the total. */
  pageView: string;
  activeSeconds: number;
  scrollPercent: number;
  demoClicks: number;
  /** The page's own address; by the time a page is left the browser may be on the next one. */
  page: { url: string; host: string; pathname: string } | null;
};

export const ANALYTICS_SECTION_ATTRIBUTE = "data-ade-analytics-section";
export const ANALYTICS_FEATURE_ATTRIBUTE = "data-ade-analytics-feature";
export const ANALYTICS_CTA_ATTRIBUTE = "data-ade-analytics-cta";
export const ANALYTICS_CTA_POSITION_ATTRIBUTE = "data-ade-analytics-position";
/** A part of the page that sends its own events: clicks in it are not also unnamed link clicks. */
export const ANALYTICS_QUIET_ATTRIBUTE = "data-ade-analytics-quiet";

export const MARKETING_ANALYTICS_LIMITS = Object.freeze({
  // The sum of the per-event caps, so reading a page never uses up a click's place.
  daily: 143,
  perEvent: {
    [MARKETING_ANALYTICS_EVENTS.APP_OPENED]: 1,
    [MARKETING_ANALYTICS_EVENTS.SCREEN_VIEWED]: 12,
    [MARKETING_ANALYTICS_EVENTS.CTA_CLICKED]: 12,
    [MARKETING_ANALYTICS_EVENTS.FEATURE_USED]: 16,
    [MARKETING_ANALYTICS_EVENTS.SECTION_VIEWED]: 24,
    [MARKETING_ANALYTICS_EVENTS.LINK_CLICKED]: 16,
    [MARKETING_ANALYTICS_EVENTS.DEMO_USED]: 8,
    [MARKETING_ANALYTICS_EVENTS.PROMPT_BOX]: 32,
    [MARKETING_ANALYTICS_EVENTS.PAGE_LEFT]: 18,
    [MARKETING_ANALYTICS_EVENTS.ERROR]: 3,
    [MARKETING_ANALYTICS_EVENTS.ANALYTICS_BUDGET]: 1,
  },
  perKey: {
    [MARKETING_ANALYTICS_EVENTS.APP_OPENED]: 1,
    [MARKETING_ANALYTICS_EVENTS.SCREEN_VIEWED]: 2,
    [MARKETING_ANALYTICS_EVENTS.CTA_CLICKED]: 3,
    [MARKETING_ANALYTICS_EVENTS.FEATURE_USED]: 3,
    [MARKETING_ANALYTICS_EVENTS.SECTION_VIEWED]: 2,
    [MARKETING_ANALYTICS_EVENTS.LINK_CLICKED]: 3,
    [MARKETING_ANALYTICS_EVENTS.DEMO_USED]: 2,
    [MARKETING_ANALYTICS_EVENTS.PROMPT_BOX]: 3,
    [MARKETING_ANALYTICS_EVENTS.PAGE_LEFT]: 18,
    [MARKETING_ANALYTICS_EVENTS.ERROR]: 1,
    [MARKETING_ANALYTICS_EVENTS.ANALYTICS_BUDGET]: 1,
  },
  dedupeMs: {
    [MARKETING_ANALYTICS_EVENTS.APP_OPENED]: 86_400_000,
    [MARKETING_ANALYTICS_EVENTS.SCREEN_VIEWED]: 30_000,
    [MARKETING_ANALYTICS_EVENTS.CTA_CLICKED]: 1_500,
    [MARKETING_ANALYTICS_EVENTS.FEATURE_USED]: 1_500,
    [MARKETING_ANALYTICS_EVENTS.SECTION_VIEWED]: 30_000,
    [MARKETING_ANALYTICS_EVENTS.LINK_CLICKED]: 1_500,
    [MARKETING_ANALYTICS_EVENTS.DEMO_USED]: 30_000,
    [MARKETING_ANALYTICS_EVENTS.PROMPT_BOX]: 1_500,
    // Each report of a page view replaces the last one, so none is a duplicate.
    [MARKETING_ANALYTICS_EVENTS.PAGE_LEFT]: 0,
    [MARKETING_ANALYTICS_EVENTS.ERROR]: 60_000,
    [MARKETING_ANALYTICS_EVENTS.ANALYTICS_BUDGET]: 86_400_000,
  },
});

const SCREEN_BY_PATH: Readonly<Record<string, MarketingScreen | null>> = Object.freeze({
  "/": MARKETING_SCREENS.HOME,
  "/download": MARKETING_SCREENS.DOWNLOAD,
  "/open": MARKETING_SCREENS.OPEN_LINK,
  "/pair": MARKETING_SCREENS.PAIR,
  "/ios": MARKETING_SCREENS.IOS,
  "/pricing": MARKETING_SCREENS.PRICING,
  "/privacy": MARKETING_SCREENS.PRIVACY,
  "/security": MARKETING_SCREENS.SECURITY,
  "/terms": MARKETING_SCREENS.TERMS,
  "/_og": null,
  "/free": MARKETING_SCREENS.PRODUCT_FREE,
  "/desktop": MARKETING_SCREENS.PRODUCT_DESKTOP,
  "/web": MARKETING_SCREENS.PRODUCT_WEB,
  "/cloud": MARKETING_SCREENS.PRODUCT_CLOUD,
  "/ios-apps": MARKETING_SCREENS.PRODUCT_IOS_APPS,
  "/models": MARKETING_SCREENS.PRODUCT_MODELS,
  "/scouts": MARKETING_SCREENS.PRODUCT_SCOUTS,
  "/testing": MARKETING_SCREENS.PRODUCT_TESTING,
  "/prs": MARKETING_SCREENS.PRODUCT_PRS,
  "/upstream": MARKETING_SCREENS.PRODUCT_UPSTREAM,
});

const ALLOWED_SECTIONS = new Set<string>(Object.values(MARKETING_SECTIONS));
const ALLOWED_DEMO_TABS = new Set<string>(MARKETING_DEMO_TABS);
const ALLOWED_FEATURES = new Set<string>(Object.values(MARKETING_FEATURES));
const ALLOWED_CTA_LABELS = new Set<string>(Object.values(MARKETING_CTA_LABELS));
const ALLOWED_CTA_POSITIONS = new Set<string>(Object.values(MARKETING_CTA_POSITIONS));

/** An invite page's address without its code: `/invite/ABCD2345` is `/invite`. Never send a code. */
export function withoutInviteCode(pathname: string): string {
  return /^\/invite(\/|$)/i.test(pathname) ? "/invite" : pathname;
}

export function normalizeMarketingScreen(pathname: string): MarketingScreen | null {
  if (withoutInviteCode(pathname) === "/invite") return MARKETING_SCREENS.INVITE;
  const normalized = pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
  return Object.prototype.hasOwnProperty.call(SCREEN_BY_PATH, normalized)
    ? SCREEN_BY_PATH[normalized] ?? null
    : MARKETING_SCREENS.NOT_FOUND;
}

export function isMarketingFeature(value: string | null | undefined): value is MarketingFeature {
  return typeof value === "string" && ALLOWED_FEATURES.has(value);
}

export function isMarketingCtaLabel(value: string | null | undefined): value is MarketingCtaLabel {
  return typeof value === "string" && ALLOWED_CTA_LABELS.has(value);
}

export function isMarketingCtaPosition(
  value: string | null | undefined,
): value is MarketingCtaPosition {
  return typeof value === "string" && ALLOWED_CTA_POSITIONS.has(value);
}

export function isMarketingSection(value: string | null | undefined): value is MarketingSection {
  return typeof value === "string" && ALLOWED_SECTIONS.has(value);
}

/** The demo's open tab from its hash address (`#/work?sessionId=…` is `work`), or null. */
export function marketingDemoTab(hash: string): MarketingDemoTab | null {
  const tab = /^#\/([a-z]+)/.exec(hash)?.[1];
  return tab && ALLOWED_DEMO_TABS.has(tab) ? (tab as MarketingDemoTab) : null;
}

const SITE_HOSTS = new Set(["daex.dev", "www.daex.dev", "ade-app.dev", "www.ade-app.dev"]);
const WEB_APP_HOSTS = new Set(["app.ade-app.dev", "app.daex.dev"]);

/** Where a link goes, as one word from a closed list. The address itself is never sent. */
export function marketingLinkDestination(href: string, currentHref: string): MarketingLinkDestination | null {
  try {
    const current = new URL(currentHref);
    const url = new URL(href, current);
    if (!/^https?:$/.test(url.protocol)) return "external";
    if (WEB_APP_HOSTS.has(url.hostname)) return "web_app";
    if (url.hostname === "github.com") return "github";
    if (url.origin !== current.origin && !SITE_HOSTS.has(url.hostname)) return "external";
    if (/^\/docs(\/|$)/.test(url.pathname)) return "docs";
    if (url.pathname === current.pathname) return "same_page";
    return normalizeMarketingScreen(url.pathname);
  } catch {
    return null;
  }
}

type AnalyticsAttributeTarget = {
  getAttribute(name: string): string | null;
};

export type MarketingAnalyticsClickTarget = {
  closest(selector: string): AnalyticsAttributeTarget | null;
};

export type MarketingAnalyticsClickCaptures = {
  captureCta(
    ctaLabel: MarketingCtaLabel,
    screen: MarketingScreen,
    position: MarketingCtaPosition,
  ): void;
  captureFeature(feature: MarketingFeature, screen?: MarketingScreen): void;
  /** A link or button with no name of its own: where it goes and the section it sits in. */
  captureLink(destination: MarketingLinkDestination, screen: MarketingScreen, section: MarketingSection | null): void;
};

export function routeMarketingAnalyticsClick(
  target: MarketingAnalyticsClickTarget,
  pathname: string,
  captures: MarketingAnalyticsClickCaptures,
  currentHref = "https://daex.dev/",
): "cta" | "feature" | "link" | null {
  const screen = normalizeMarketingScreen(pathname) ?? undefined;
  const ctaTarget = target.closest(`[${ANALYTICS_CTA_ATTRIBUTE}]`);
  const ctaLabel = ctaTarget?.getAttribute(ANALYTICS_CTA_ATTRIBUTE);
  const ctaPosition = ctaTarget?.getAttribute(ANALYTICS_CTA_POSITION_ATTRIBUTE);
  if (isMarketingCtaLabel(ctaLabel) && isMarketingCtaPosition(ctaPosition) && screen) {
    captures.captureCta(ctaLabel, screen, ctaPosition);
    return "cta";
  }

  const featureTarget = target.closest(`[${ANALYTICS_FEATURE_ATTRIBUTE}]`);
  const feature = featureTarget?.getAttribute(ANALYTICS_FEATURE_ATTRIBUTE);
  if (isMarketingFeature(feature)) {
    captures.captureFeature(feature, screen);
    return "feature";
  }

  // The link pages show what their link carries, and scanners press everything on them.
  if (!screen || isMarketingLinkScreen(screen) || target.closest(`[${ANALYTICS_QUIET_ATTRIBUTE}]`)) return null;
  const control = target.closest("a[href], button, summary");
  if (!control) return null;
  const href = control.getAttribute("href");
  const destination = href === null ? "button" : marketingLinkDestination(href, currentHref);
  if (!destination) return null;
  const section = target.closest(`[${ANALYTICS_SECTION_ATTRIBUTE}]`)?.getAttribute(ANALYTICS_SECTION_ATTRIBUTE);
  captures.captureLink(destination, screen, isMarketingSection(section) ? section : null);
  return "link";
}

export type StorageLike = Pick<Storage, "getItem" | "setItem" | "removeItem">;

const UTM_KEYS = ["utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content"] as const;
const ATTRIBUTION_VALUE_MAX = 200;

export type MarketingLanding = {
  referrer: string | null;
  referringDomain: string | null;
  utm: Partial<Record<(typeof UTM_KEYS)[number], string>>;
  /** An ad's campaign slug from `?daex_src=` (e.g. `free-machines-ad`), as `campaignSlug` makes it. */
  campaign?: string | null;
};

/**
 * A campaign slug: lowercase, runs of anything outside `[a-z0-9]` become one
 * hyphen, at most 64 characters; null when nothing is left. The account
 * server keeps only values in this shape (`signupCampaignSlug` in
 * apps/account-directory/src/signupAnalytics.ts).
 */
export function campaignSlug(value: string | null | undefined): string | null {
  const slug = (value ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+/, "").slice(0, 64).replace(/-+$/, "");
  return slug || null;
}

function boundedValue(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed.slice(0, ATTRIBUTION_VALUE_MAX) : null;
}

/**
 * Where a visit came from, read once when the visitor lands. A referrer from
 * this site itself is no referrer. Only the referrer's origin and path are
 * kept, never its query or fragment.
 */
export function readMarketingLanding(href: string, referrer: string): MarketingLanding {
  const utm: MarketingLanding["utm"] = {};
  let host = "";
  let campaign: string | null = null;
  try {
    const url = new URL(href);
    host = url.hostname;
    campaign = campaignSlug(url.searchParams.get("daex_src"));
    for (const key of UTM_KEYS) {
      const value = boundedValue(url.searchParams.get(key));
      if (value) utm[key] = value;
    }
  } catch {
    // A malformed location carries no campaign.
  }
  let external: URL | null = null;
  try {
    const parsed = referrer ? new URL(referrer) : null;
    if (parsed && /^https?:$/.test(parsed.protocol) && parsed.hostname !== host) external = parsed;
  } catch {
    external = null;
  }
  return {
    referrer: external ? boundedValue(`${external.origin}${withoutInviteCode(external.pathname)}`) : null,
    referringDomain: external ? boundedValue(external.hostname) : null,
    utm,
    campaign,
  };
}

/**
 * The page as PostHog should see it: origin and path, plus only the utm_*
 * parameters. Other query parameters and the fragment can hold pairing codes
 * or links a visitor opened, so they never leave the browser.
 */
export function marketingCurrentUrl(href: string): { url: string; host: string; pathname: string } | null {
  try {
    const url = new URL(href);
    const kept = new URLSearchParams();
    for (const key of UTM_KEYS) {
      const value = boundedValue(url.searchParams.get(key));
      if (value) kept.set(key, value);
    }
    const query = kept.toString();
    const pathname = withoutInviteCode(url.pathname);
    return {
      url: `${url.origin}${pathname}${query ? `?${query}` : ""}`.slice(0, 2 * ATTRIBUTION_VALUE_MAX),
      host: url.hostname,
      pathname: pathname.slice(0, ATTRIBUTION_VALUE_MAX),
    };
  } catch {
    return null;
  }
}

/** The landing as PostHog properties: `$referrer`, `$referring_domain`, `utm_*`. */
export function marketingLandingProperties(landing: MarketingLanding): Record<string, string> {
  return {
    $referrer: landing.referrer ?? "$direct",
    $referring_domain: landing.referringDomain ?? "$direct",
    ...landing.utm,
    ...(landing.campaign ? { daex_campaign: landing.campaign } : {}),
  };
}

/** The first landing this browser ever had, kept so a later visit's click still names it. */
export function firstTouchProperties(landing: MarketingLanding): Record<string, string> {
  const properties: Record<string, string> = {
    first_referring_domain: landing.referringDomain ?? "$direct",
  };
  for (const key of ["utm_source", "utm_medium", "utm_campaign"] as const) {
    const value = landing.utm[key];
    if (value) properties[`first_${key}`] = value;
  }
  if (landing.campaign) properties.first_daex_campaign = landing.campaign;
  return properties;
}

type DropReason = "daily_cap" | "event_cap" | "key_cap" | "duplicate" | "transport";

type DayState = {
  day: string;
  sent: number;
  eventCounts: Partial<Record<MarketingAnalyticsEvent, number>>;
  keyCounts: Record<string, number>;
  dropped: Partial<Record<DropReason, number>>;
  lastCapturedAt: Record<string, number>;
};

type PendingBudgetSummary = {
  sentCount: number;
  droppedCount: number;
  dropReason: DropReason | "none";
};

type PersistedState = {
  version: 1;
  current: DayState;
  pending?: PendingBudgetSummary;
};

export type PostHogCapturePayload = {
  api_key: string;
  distinct_id: string;
  event: MarketingAnalyticsEvent;
  properties: Record<string, string | number | boolean>;
  /** When the event happened, for one that waited (see `heldUntil`). */
  timestamp?: string;
};

export type MarketingAnalyticsTransport = (payload: PostHogCapturePayload) => Promise<void> | void;

export type CaptureDisposition = "sent" | "held" | "disabled" | "dropped";

type MarketingAnalyticsOptions = {
  projectToken: string;
  storage: StorageLike;
  transport: MarketingAnalyticsTransport;
  isEnabled: () => boolean;
  /** Attribution for each event: the current page and the visit's landing. */
  context?: () => Record<string, string>;
  /** Active PostHog replay `$session_id`, when replay is recording. */
  getReplaySessionId?: () => string | null;
  /**
   * While this answers false, events wait in memory, before any quota, dedupe
   * or storage write, with the page and time they happened on;
   * `releaseHeld()` sends them. Events that never get released cost nothing.
   */
  heldUntil?: () => boolean;
  now?: () => Date;
  idFactory?: () => string;
};

type HeldEvent = {
  event: MarketingAnalyticsEvent;
  properties: Record<string, string | number | boolean>;
  key: string;
  context: Record<string, string>;
  at: Date;
};

const HELD_EVENT_LIMIT = 50;

const STATE_STORAGE_KEY = "ade.analytics.marketing.budget.v1";
export const DISTINCT_ID_STORAGE_KEY = "ade.analytics.marketing.id.v1";
export const FIRST_TOUCH_STORAGE_KEY = "ade.analytics.marketing.first-touch.v1";
/** This tab's landing (`marketingLandingProperties`), kept in sessionStorage. */
export const LANDING_STORAGE_KEY = "ade.analytics.marketing.landing.v1";
export const VALID_DISTINCT_ID = /^[A-Za-z0-9_-]{16,128}$/;
const VALID_REPLAY_SESSION_ID = /^[A-Za-z0-9_-]{8,128}$/;

export function normalizeMarketingReplaySessionId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return VALID_REPLAY_SESSION_ID.test(trimmed) ? trimmed : null;
}

function utcDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function freshDay(day: string): DayState {
  return {
    day,
    sent: 0,
    eventCounts: {},
    keyCounts: {},
    dropped: {},
    lastCapturedAt: {},
  };
}

function totalDropped(state: DayState): number {
  return Object.values(state.dropped).reduce((sum, value) => sum + (value ?? 0), 0);
}

function primaryDropReason(state: DayState): DropReason | "none" {
  let selected: DropReason | "none" = "none";
  let count = 0;
  for (const [reason, value] of Object.entries(state.dropped) as Array<[DropReason, number]>) {
    if (value > count) {
      selected = reason;
      count = value;
    }
  }
  return selected;
}

function parseState(raw: string | null, day: string): PersistedState {
  if (!raw) return { version: 1, current: freshDay(day) };
  try {
    const parsed = JSON.parse(raw) as Partial<PersistedState>;
    if (parsed.version !== 1 || !parsed.current || typeof parsed.current.day !== "string") {
      return { version: 1, current: freshDay(day) };
    }
    const current: DayState = {
      day: parsed.current.day,
      sent: Number.isFinite(parsed.current.sent) && parsed.current.sent >= 0 ? parsed.current.sent : 0,
      eventCounts: parsed.current.eventCounts ?? {},
      keyCounts: parsed.current.keyCounts ?? {},
      dropped: parsed.current.dropped ?? {},
      lastCapturedAt: parsed.current.lastCapturedAt ?? {},
    };
    return { version: 1, current, ...(parsed.pending ? { pending: parsed.pending } : {}) };
  } catch {
    return { version: 1, current: freshDay(day) };
  }
}

function mergePending(previous: PendingBudgetSummary | undefined, state: DayState): PendingBudgetSummary {
  const droppedCount = totalDropped(state);
  if (!previous) {
    return {
      sentCount: state.sent,
      droppedCount,
      dropReason: primaryDropReason(state),
    };
  }
  return {
    sentCount: previous.sentCount + state.sent,
    droppedCount: previous.droppedCount + droppedCount,
    dropReason: previous.dropReason === "none" ? primaryDropReason(state) : previous.dropReason,
  };
}

export class MarketingAnalytics {
  private readonly projectToken: string;
  private readonly storage: StorageLike;
  private readonly transport: MarketingAnalyticsTransport;
  private readonly isEnabled: () => boolean;
  private readonly now: () => Date;
  private readonly idFactory: () => string;
  private readonly context: () => Record<string, string>;
  private readonly getReplaySessionId: () => string | null;
  private readonly heldUntil: (() => boolean) | null;
  private held: HeldEvent[] = [];
  private storageHealthy = true;

  constructor(options: MarketingAnalyticsOptions) {
    this.projectToken = options.projectToken;
    this.storage = options.storage;
    this.transport = options.transport;
    this.isEnabled = options.isEnabled;
    this.now = options.now ?? (() => new Date());
    this.idFactory = options.idFactory ?? (() => crypto.randomUUID());
    this.context = options.context ?? (() => ({}));
    this.getReplaySessionId = options.getReplaySessionId ?? (() => null);
    this.heldUntil = options.heldUntil ?? null;
  }

  /** Sends the events that waited for `heldUntil`, each as it would have gone then. */
  releaseHeld(): void {
    // Duplicates inside the held batch are judged against each other too: the
    // stored last time can be a newer one from another tab.
    const accepted = new Map<string, number>();
    for (const item of this.held.splice(0)) {
      const eventKey = `${item.event}:${item.key}`;
      const at = item.at.getTime();
      const previous = accepted.get(eventKey);
      if (previous !== undefined && Math.abs(at - previous) < MARKETING_ANALYTICS_LIMITS.dedupeMs[item.event]) {
        if (this.storageHealthy) this.recordDrop(this.readState(this.now()), "duplicate");
        continue;
      }
      if (this.capture(item.event, item.properties, item.key, item) === "sent") accepted.set(eventKey, at);
    }
  }

  /** `screen` is the page the visit landed on; link pages never count as a visit. */
  captureAppOpened(screen: MarketingScreen): CaptureDisposition {
    if (isMarketingLinkScreen(screen)) return "disabled";
    return this.capture(
      MARKETING_ANALYTICS_EVENTS.APP_OPENED,
      { action: "opened", runtime_mode: "web", screen },
      "app",
    );
  }

  captureScreen(screen: MarketingScreen): CaptureDisposition {
    return this.capture(
      MARKETING_ANALYTICS_EVENTS.SCREEN_VIEWED,
      { action: "viewed", screen },
      screen,
    );
  }

  captureFeature(feature: MarketingFeature, screen?: MarketingScreen): CaptureDisposition {
    return this.capture(
      MARKETING_ANALYTICS_EVENTS.FEATURE_USED,
      { action: "clicked", feature, ...(screen ? { screen } : {}) },
      feature,
    );
  }

  captureCta(
    ctaLabel: MarketingCtaLabel,
    screen: MarketingScreen,
    position: MarketingCtaPosition,
  ): CaptureDisposition {
    return this.capture(
      MARKETING_ANALYTICS_EVENTS.CTA_CLICKED,
      { action: "clicked", cta_label: ctaLabel, screen, position },
      `${ctaLabel}:${screen}:${position}`,
    );
  }

  captureSection(section: MarketingSection, screen: MarketingScreen): CaptureDisposition {
    return this.capture(
      MARKETING_ANALYTICS_EVENTS.SECTION_VIEWED,
      { action: "viewed", section, screen },
      `${section}:${screen}`,
    );
  }

  captureLink(
    destination: MarketingLinkDestination,
    screen: MarketingScreen,
    section: MarketingSection | null,
  ): CaptureDisposition {
    return this.capture(
      MARKETING_ANALYTICS_EVENTS.LINK_CLICKED,
      { action: "clicked", destination, screen, ...(section ? { section } : {}) },
      `${destination}:${screen}:${section ?? "none"}`,
    );
  }

  captureDemo(demoTab: MarketingDemoTab, screen: MarketingScreen): CaptureDisposition {
    return this.capture(
      MARKETING_ANALYTICS_EVENTS.DEMO_USED,
      { action: "clicked", demo_tab: demoTab, screen },
      `${demoTab}:${screen}`,
    );
  }

  /** The hero was shown, in either group (`home_box_group` is on every event): the test's exposure. */
  capturePromptExposure(screen: MarketingPromptScreen): CaptureDisposition {
    return this.capture(MARKETING_ANALYTICS_EVENTS.PROMPT_BOX, { action: "seen", screen }, `seen:${screen}`);
  }

  capturePromptBox(step: MarketingPromptStep, screen: MarketingPromptScreen): CaptureDisposition {
    return this.capture(
      MARKETING_ANALYTICS_EVENTS.PROMPT_BOX,
      {
        action: step.action,
        model: step.model,
        computer: step.computer,
        prompt_length: promptLengthRange(step.promptLength),
        screen,
        ...(step.signIn ? { auth_method: step.signIn } : {}),
      },
      `${step.action}:${step.signIn ?? "none"}:${screen}`,
    );
  }

  capturePageLeft(screen: MarketingScreen, engagement: MarketingPageEngagement): CaptureDisposition {
    const { page } = engagement;
    return this.capture(
      MARKETING_ANALYTICS_EVENTS.PAGE_LEFT,
      {
        ...(page ? { $current_url: page.url, $host: page.host, $pathname: page.pathname } : {}),
        action: "left",
        screen,
        page_view: engagement.pageView,
        active_seconds: Math.round(engagement.activeSeconds),
        scroll_percent: Math.round(engagement.scrollPercent),
        demo_clicks: engagement.demoClicks,
      },
      engagement.pageView,
    );
  }

  captureError(errorKind: MarketingErrorKind): CaptureDisposition {
    return this.capture(
      MARKETING_ANALYTICS_EVENTS.ERROR,
      { action: "observed", error_kind: errorKind },
      errorKind,
    );
  }

  /**
   * The anonymous id this browser's events carry, so a session replay joins
   * them. Null while analytics is off or storage is unusable.
   */
  replayDistinctId(): string | null {
    if (!this.projectToken || !this.isEnabled() || !this.storageHealthy) return null;
    return this.distinctId();
  }

  reset(): void {
    this.held = [];
    // Opting out rotates the anonymous identity without resetting quota state;
    // repeated off/on cycles therefore cannot bypass the daily event ceiling.
    this.safeRemove(DISTINCT_ID_STORAGE_KEY);
    this.safeRemove(FIRST_TOUCH_STORAGE_KEY);
  }

  private capture(
    event: MarketingAnalyticsEvent,
    properties: Record<string, string | number | boolean>,
    key: string,
    heldEvent?: HeldEvent,
  ): CaptureDisposition {
    if (!this.projectToken || !this.isEnabled() || !this.storageHealthy) return "disabled";
    if (!heldEvent && this.heldUntil && !this.heldUntil()) {
      if (this.held.length >= HELD_EVENT_LIMIT) return "dropped";
      this.held.push({ event, properties, key, context: this.safeContext(), at: this.now() });
      return "held";
    }
    const now = this.now();
    const state = this.readState(now);
    if (!this.storageHealthy) return "disabled";
    this.emitPendingBudget(state, now);
    if (!this.storageHealthy) return "disabled";
    return this.reserveAndSend(state, event, properties, key, now, heldEvent);
  }

  private readState(now: Date): PersistedState {
    const day = utcDay(now);
    const state = parseState(this.safeGet(STATE_STORAGE_KEY), day);
    if (state.current.day === day) return state;
    const next: PersistedState = {
      version: 1,
      current: freshDay(day),
      pending: mergePending(state.pending, state.current),
    };
    this.writeState(next);
    return next;
  }

  private emitPendingBudget(state: PersistedState, now: Date): void {
    const pending = state.pending;
    if (!pending) return;
    delete state.pending;
    this.writeState(state);
    this.reserveAndSend(
      state,
      MARKETING_ANALYTICS_EVENTS.ANALYTICS_BUDGET,
      {
        action: "daily_rollup",
        sent_count: pending.sentCount,
        dropped_count: pending.droppedCount,
        drop_reason: pending.dropReason,
      },
      "daily_rollup",
      now,
    );
  }

  private reserveAndSend(
    state: PersistedState,
    event: MarketingAnalyticsEvent,
    properties: Record<string, string | number | boolean>,
    key: string,
    now: Date,
    heldEvent?: HeldEvent,
  ): CaptureDisposition {
    const current = state.current;
    const eventKey = `${event}:${key}`;
    // Duplicates are judged by when the event happened; a held event can be
    // released long after, and after a newer one from another tab, so the gap
    // counts either way. The day's quota still counts at send time.
    const nowMs = (heldEvent?.at ?? now).getTime();
    const lastCapturedAt = current.lastCapturedAt[eventKey] ?? 0;
    if (Math.abs(nowMs - lastCapturedAt) < MARKETING_ANALYTICS_LIMITS.dedupeMs[event]) {
      return this.recordDrop(state, "duplicate");
    }
    if (current.sent >= MARKETING_ANALYTICS_LIMITS.daily) {
      return this.recordDrop(state, "daily_cap");
    }
    const eventCount = current.eventCounts[event] ?? 0;
    if (eventCount >= MARKETING_ANALYTICS_LIMITS.perEvent[event]) {
      return this.recordDrop(state, "event_cap");
    }
    const keyCount = current.keyCounts[eventKey] ?? 0;
    if (keyCount >= MARKETING_ANALYTICS_LIMITS.perKey[event]) {
      return this.recordDrop(state, "key_cap");
    }

    current.sent += 1;
    current.eventCounts[event] = eventCount + 1;
    current.keyCounts[eventKey] = keyCount + 1;
    current.lastCapturedAt[eventKey] = Math.max(lastCapturedAt, nowMs);
    this.writeState(state);
    if (!this.storageHealthy) return "disabled";

    const distinctId = this.distinctId();
    if (!distinctId) return "disabled";
    const replaySessionId = this.safeReplaySessionId();

    const payload: PostHogCapturePayload = {
      api_key: this.projectToken,
      distinct_id: distinctId,
      event,
      ...(heldEvent ? { timestamp: heldEvent.at.toISOString() } : {}),
      properties: {
        ...(heldEvent?.context ?? this.safeContext()),
        ...(replaySessionId ? { $session_id: replaySessionId } : {}),
        surface: "web",
        route_kind: "marketing",
        $process_person_profile: false,
        $geoip_disable: true,
        ...properties,
      },
    };

    try {
      void Promise.resolve(this.transport(payload)).catch(() => this.recordTransportFailure());
    } catch {
      this.recordTransportFailure();
    }
    return "sent";
  }

  private recordDrop(state: PersistedState, reason: DropReason): CaptureDisposition {
    state.current.dropped[reason] = (state.current.dropped[reason] ?? 0) + 1;
    this.writeState(state);
    return "dropped";
  }

  private recordTransportFailure(): void {
    if (!this.isEnabled()) return;
    const state = this.readState(this.now());
    state.current.dropped.transport = (state.current.dropped.transport ?? 0) + 1;
    this.writeState(state);
  }

  private distinctId(): string | null {
    const existing = this.safeGet(DISTINCT_ID_STORAGE_KEY);
    if (!this.storageHealthy) return null;
    if (existing && VALID_DISTINCT_ID.test(existing)) return existing;
    const created = this.idFactory().replace(/[^A-Za-z0-9_-]/g, "").slice(0, 128);
    const value = VALID_DISTINCT_ID.test(created) ? created : `adeweb_${Math.random().toString(36).slice(2)}_${Date.now()}`;
    this.safeSet(DISTINCT_ID_STORAGE_KEY, value);
    return this.storageHealthy ? value : null;
  }

  private safeContext(): Record<string, string> {
    try {
      return this.context();
    } catch {
      return {};
    }
  }

  private safeReplaySessionId(): string | null {
    try {
      return normalizeMarketingReplaySessionId(this.getReplaySessionId());
    } catch {
      return null;
    }
  }

  private writeState(state: PersistedState): void {
    this.safeSet(STATE_STORAGE_KEY, JSON.stringify(state));
  }

  private safeGet(key: string): string | null {
    try {
      return this.storage.getItem(key);
    } catch {
      this.storageHealthy = false;
      return null;
    }
  }

  private safeSet(key: string, value: string): void {
    try {
      this.storage.setItem(key, value);
    } catch {
      // Without durable quota state, analytics fails closed so reloads cannot
      // reset and bypass the browser/day ceiling.
      this.storageHealthy = false;
    }
  }

  private safeRemove(key: string): void {
    try {
      this.storage.removeItem(key);
    } catch {
      this.storageHealthy = false;
    }
  }
}
