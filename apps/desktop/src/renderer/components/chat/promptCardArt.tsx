/**
 * The things a prompt card's window shows (`PromptCard.tsx`). Each one is what
 * the card is about, and carries something real: the price, the computer's
 * name, the site, the app's own logo. A mark is always the maker's own art,
 * never redrawn; with none, the object stays plain.
 */
import { useId, type CSSProperties, type ReactNode } from "react";
import { Plugs, Robot } from "@phosphor-icons/react";
import type { ApprovalAbout } from "../../../shared/approvalAbout";
import { cutTextAtCodePoint } from "../../../shared/codePointText";
import { COMPOSIO_CURATED_APPS } from "../../../shared/composioConnections";
import { MCP_CATALOGUE, mcpCatalogueEntry, type McpCatalogueEntry } from "../../../shared/mcpCatalogue";
import tuxArt from "../../assets/os-marks/tux.webp";
import { ComposioAppIcon } from "../settings/integrations/appIcons";
import type { IntegrationHeroBrand } from "../settings/integrations/integrationBrand";
import { mcpCatalogueBrand } from "../settings/mcp/mcpCatalogueBrand";
import { ProviderLogo } from "../shared/ProviderLogos";
import { BrandMark } from "../terminals/workToolBrandMarks";

function Thing({ width, height, dy = 0, tall = false, children }: { width: number; height: number; dy?: number; tall?: boolean; children: ReactNode }) {
  return <span className="ade-pc-thing" data-tall={tall || undefined} style={{ width, height, marginTop: dy }}>{children}</span>;
}

/** Something laid on the drawing, at a point on it. */
function On({ x, y, size, tilt = 0, style, children }: { x: number; y: number; size: number; tilt?: number; style?: CSSProperties; children: ReactNode }) {
  return (
    <span className="ade-pc-on" style={{ left: x, top: y, width: size, height: size, transform: tilt ? `rotate(${tilt}deg)` : undefined, ...style }}>
      {children}
    </span>
  );
}

/** An app's mark on its own tile, like the icon on a phone. */
export function AppTile({ size, background, color, children }: { size: number; background: string; color?: string; children: ReactNode }) {
  return (
    <span className="ade-pc-app-tile" style={{ width: size, height: size, borderRadius: size * 0.24, background, color }}>{children}</span>
  );
}

/** GitHub, Linear, Jira or App Store Connect as its app icon. */
export function IntegrationTile({ brand, size }: { brand: Pick<IntegrationHeroBrand, "accent" | "lightBanner" | "logo">; size: number }) {
  return (
    <AppTile size={size} background={brand.lightBanner ? "#fff" : brand.accent} color={brand.logo.face}>
      {brand.logo.mark(Math.round(size * 0.6))}
    </AppTile>
  );
}

/** A server in the MCP catalogue as its app icon: a dark or pale brand sits on white, any other on its own color. */
export function McpTile({ entry, size }: { entry: McpCatalogueEntry; size: number }) {
  const { logo, inkDark } = mcpCatalogueBrand(entry);
  const mark = logo.mark(Math.round(size * 0.58));
  return inkDark
    ? <AppTile size={size} background="#fff" color="#111114">{mark}</AppTile>
    : <AppTile size={size} background={entry.brand.hex} color="#fff">{mark}</AppTile>;
}

/** Where a key's name starts with the build tool that reads it, not with whose key it is. */
const KEY_NAME_LEAD = /^(?:(?:VITE|NEXT_PUBLIC|EXPO_PUBLIC|REACT_APP|NUXT|PUBLIC|TEST|DEV|STAGING|PROD)_)+/;
/** Model providers, by the word their keys start with. */
const KEY_PROVIDERS: Record<string, string> = {
  OPENAI: "openai", ANTHROPIC: "anthropic", CLAUDE: "claude", GEMINI: "gemini", GOOGLE: "google", XAI: "xai", GROK: "grok",
  GROQ: "groq", OPENROUTER: "openrouter", QWEN: "qwen", MOONSHOT: "moonshotai", CURSOR: "cursor",
};
/** Catalogue names that are also plain words: `TIME_ZONE` is nobody's key. */
const PLAIN_WORDS = new Set(["TIME", "MEMORY", "FETCH", "GIT", "CLOSE", "HEX", "MAKE", "PARALLEL", "JAM", "MERCURY"]);
const KEY_ALIASES: Record<string, string> = { GH: "GITHUB", JIRA: "ATLASSIAN", AWS: "AWSKNOWLEDGE", SHOPIFY: "SHOPIFYDEV", HF: "HUGGINGFACE", CF: "CLOUDFLARE", BRAVE: "BRAVESEARCH" };
const word = (value: string) => value.toUpperCase().replace(/[^A-Z0-9]/g, "");

let catalogueByWord: Map<string, McpCatalogueEntry> | null = null;
let appsByWord: Map<string, { slug: string; name: string }> | null = null;

/** Whose key it is, when its name says so (`STRIPE_SECRET_KEY`), as that app's icon. Null: nobody we know. */
export function secretAppMark(name: string, size: number): ReactNode {
  catalogueByWord ??= new Map(MCP_CATALOGUE.filter((entry) => entry.brand.path && !PLAIN_WORDS.has(word(entry.id))).map((entry) => [word(entry.id), entry]));
  appsByWord ??= new Map(COMPOSIO_CURATED_APPS.map((app) => [word(app.slug), app]));
  const parts = name.toUpperCase().replace(KEY_NAME_LEAD, "").split(/[^A-Z0-9]+/);
  for (const lead of [parts.slice(0, 2).join(""), parts[0] ?? ""]) {
    const key = KEY_ALIASES[lead] ?? lead;
    const family = KEY_PROVIDERS[key];
    if (family) return <AppTile size={size} background="#fff" color="#111114"><ProviderLogo family={family} size={Math.round(size * 0.66)} /></AppTile>;
    const entry = catalogueByWord.get(key);
    if (entry) return <McpTile entry={entry} size={size} />;
    const app = appsByWord.get(key);
    if (app) return <ComposioAppIcon slug={app.slug} name={app.name} size={size} />;
  }
  return null;
}

const CLOUD = "M30 86C14 86 4 76 4 62.5 4 50 13 41 25 39.5 28 24 40.5 14 56 14c15 0 26.5 8.5 31 22 17.5 0 30 10.5 30 26 0 15-11.5 24-26 24Z";

function Cloud({ y = 0 }: { y?: number }) {
  const id = useId();
  return (
    <g transform={`translate(0 ${y})`}>
      <defs>
        <radialGradient id={id} cx=".4" cy=".15" r="1">
          <stop stopColor="#fff" />
          <stop offset=".62" stopColor="#e8e6fb" />
          <stop offset="1" stopColor="#b4aee6" />
        </radialGradient>
      </defs>
      <path d={CLOUD} fill={`url(#${id})`} className="ade-pc-lift" />
    </g>
  );
}

export type PriceTag = { amount: string; unit?: string | null };

function Tag({ price, x, y }: { price: PriceTag; x: number; y: number }) {
  return (
    <g transform={`translate(${x} ${y}) rotate(5)`} className="ade-pc-lift-near">
      <path d="M12 0H64a6 6 0 0 1 6 6V32a6 6 0 0 1-6 6H12L0 19Z" fill="#ffd66b" />
      <circle cx="11" cy="19" r="3.2" fill="#5b4a9b" />
      <text x="41" y={price.unit ? 17 : 24} textAnchor="middle" fontWeight="700" fontSize="14.5" fill="#2f2610">{price.amount}</text>
      {price.unit ? <text x="41" y="30" textAnchor="middle" fontWeight="500" fontSize="10" fill="#6d5a1c">{price.unit}</text> : null}
    </g>
  );
}

/** A DAEX Cloud computer: Tux sitting on a cloud (credited in `NOTICE`), a Mac mini or an iPhone, and what it costs. */
export function CloudComputerArt({ os, price }: { os: "linux" | "mac" | "iphone"; price: PriceTag | null }) {
  if (os === "mac") {
    return (
      <Thing width={120} height={112}>
        <svg width="120" height="112" viewBox="0 0 120 112">
          <Cloud y={14} />
          <g transform="translate(20 6) scale(1.34)" className="ade-pc-lift-near">
            <path d="M30 0 62 12 30 25-2 12Z" fill="#f4f5f8" />
            <path d="M-2 12 30 25V36L-2 23Z" fill="#c6c9d4" />
            <path d="M62 12 30 25V36L62 23Z" fill="#a9adbb" />
            <g transform="matrix(1.3333 .5208 -1.3333 .5208 30 0) translate(5 5)" style={{ color: "#3c3f4b" }}>
              <BrandMark brand="apple" size={14} />
            </g>
          </g>
          {price ? <Tag price={price} x={48} y={72} /> : null}
        </svg>
      </Thing>
    );
  }
  if (os === "iphone") {
    return (
      <Thing width={120} height={118}>
        <svg width="120" height="118" viewBox="0 0 120 118">
          <Cloud y={20} />
          <g transform="translate(34 2) rotate(-7)" className="ade-pc-lift-near">
            <rect width="42" height="80" rx="10" fill="#17161f" />
            <rect x="3" y="3" width="36" height="74" rx="7.5" fill="#6e63d9" />
            <rect x="14" y="6.5" width="14" height="4" rx="2" fill="#17161f" />
            <g transform="translate(11 25)" style={{ color: "#fff" }}><BrandMark brand="apple" size={20} /></g>
          </g>
          {price ? <Tag price={price} x={50} y={78} /> : null}
        </svg>
      </Thing>
    );
  }
  return (
    <Thing width={120} height={104}>
      <svg width="120" height="104" viewBox="0 0 120 104">
        <Cloud y={14} />
        <image href={tuxArt} x="28" y="0" width="52" height="62" className="ade-pc-lift-near" />
        {price ? <Tag price={price} x={50} y={64} /> : null}
      </svg>
    </Thing>
  );
}

/** An app being plugged in: its own icon is the plug. */
export function PlugArt({ app, state = "apart" }: { app: ReactNode; state?: "apart" | "near" | "in" }) {
  const moved = { transform: `translateX(${{ apart: 0, near: 13, in: 24 }[state]}px)` };
  return (
    <Thing width={132} height={84}>
      <svg width="132" height="84" viewBox="0 0 132 84">
        <g className="ade-pc-plug" style={moved}>
          <path d="M-320 104C-190 70-120 112-60 92-14 77-8 44 18 42" stroke="#1d1b26" strokeWidth="7" fill="none" strokeLinecap="round" />
          <g className="ade-pc-lift">
            <rect x="66" y="22" width="7" height="40" rx="2.5" fill="#3b3848" />
            <rect x="73" y="28" width="15" height="6" rx="2" fill="#dfe1e9" />
            <rect x="73" y="50" width="15" height="6" rx="2" fill="#dfe1e9" />
          </g>
        </g>
        <g className="ade-pc-lift">
          <rect x="97" y="8" width="60" height="68" rx="13" fill="#f6f4ef" />
          <circle cx="126" cy="42" r="21" fill="#dcd8cd" />
          <rect x="113" y="28" width="8" height="6" rx="2" fill="#33302a" />
          <rect x="113" y="50" width="8" height="6" rx="2" fill="#33302a" />
        </g>
      </svg>
      <span className="ade-pc-plug" style={{ position: "absolute", inset: 0, ...moved }}>
        <On x={12} y={14} size={56} style={{ filter: "drop-shadow(0 7px 7px rgba(12, 8, 50, .45))" }}>{app}</On>
      </span>
    </Thing>
  );
}

/** Mail about to go out: who it is for, the app that sends it, and the scout on the stamp. */
export function EnvelopeArt({ to, app, stamp }: { to: string | null; app: ReactNode; stamp: ReactNode }) {
  return (
    <Thing width={118} height={84}>
      <span className="ade-pc-tilt">
        <svg width="118" height="82" viewBox="0 0 118 82" className="ade-pc-lift">
          <rect width="118" height="82" rx="8" fill="#fbf8f1" />
          <path d="M0 9 52 45a12 12 0 0 0 14 0L118 9" fill="none" stroke="#d9d2c3" strokeWidth="2" />
          <rect x="86" y="7" width="25" height="28" rx="2" fill="#fff" stroke="#e39a77" strokeWidth="1.5" strokeDasharray="2.5 1.8" />
          {to ? <text x="11" y="66" fontWeight="600" fontSize={to.length > 12 ? 10.5 : 12} fill="#2a2733">{to.length > 16 ? `${to.slice(0, 15)}…` : to}</text> : null}
          <rect x="11" y="71" width="44" height="3" rx="1.5" fill="#d5cfc2" />
        </svg>
        <On x={89} y={11} size={19}>{stamp}</On>
        <On x={44} y={24} size={30} style={{ filter: "drop-shadow(0 2px 3px rgba(12, 8, 50, .35))" }}>{app}</On>
      </span>
    </Thing>
  );
}

/** Any other thing an app is about to do: a filled-in slip with the app's icon on it. */
export function SlipArt({ app }: { app: ReactNode }) {
  return (
    <Thing width={104} height={104}>
      <span className="ade-pc-tilt">
        <svg width="104" height="104" viewBox="0 0 104 104" className="ade-pc-lift">
          <path d="M18 6a6 6 0 0 1 6-6h56a6 6 0 0 1 6 6v98l-8.5-6-8.5 6-8.5-6-8.5 6-8.5-6-8.5 6-8.5-6-8.5 6Z" fill="#fbf8f1" />
          <rect x="29" y="62" width="46" height="4" rx="2" fill="#d5cfc2" />
          <rect x="29" y="72" width="34" height="4" rx="2" fill="#d5cfc2" />
          <rect x="29" y="82" width="40" height="4" rx="2" fill="#d5cfc2" />
        </svg>
        <On x={31} y={10} size={42} style={{ filter: "drop-shadow(0 3px 4px rgba(12, 8, 50, .3))" }}>{app}</On>
      </span>
    </Thing>
  );
}

/** Where a key goes. `app`: whose key it is, when its name says so. */
export function SafeArt({ app }: { app?: ReactNode }) {
  const id = useId();
  return (
    <Thing width={104} height={94}>
      <svg width="104" height="94" viewBox="0 0 104 94" className="ade-pc-lift">
        <defs>
          <linearGradient id={id} x1="0" y1="0" x2="1" y2="1"><stop stopColor="#eef0f5" /><stop offset="1" stopColor="#a9aebd" /></linearGradient>
        </defs>
        <rect x="14" y="84" width="15" height="9" rx="2.5" fill="#7f8494" />
        <rect x="75" y="84" width="15" height="9" rx="2.5" fill="#7f8494" />
        <rect width="104" height="87" rx="14" fill={`url(#${id})`} />
        <rect x="8" y="8" width="88" height="71" rx="8.5" fill="none" stroke="#8d92a3" strokeWidth="1.6" />
        <circle cx="52" cy="43" r="20" fill="#cfd3dd" stroke="#828798" strokeWidth="2" />
        <g transform="rotate(38 52 43)" fill="#565b6b"><rect x="49.3" y="27" width="5.4" height="32" rx="2.7" /><rect x="36" y="40.3" width="32" height="5.4" rx="2.7" /></g>
        <circle cx="52" cy="43" r="5" fill="#3d414e" />
      </svg>
      {app ? <On x={72} y={-9} size={36} tilt={7} style={{ filter: "drop-shadow(0 4px 5px rgba(12, 8, 50, .45))" }}>{app}</On> : null}
    </Thing>
  );
}

/** A computer packed up to leave: its name on the label, its maker's mark on the box. */
export function MovingBoxArt({ name, os }: { name: string; os: "apple" | "windows" | "linux" | null }) {
  const label = name.length > 11 ? `${name.slice(0, 10)}…` : name;
  return (
    <Thing width={116} height={102}>
      <svg width="116" height="102" viewBox="0 0 262 224" className="ade-pc-lift">
        <path d="M18 74 131 40l113 34-113 38Z" fill="#83592f" />
        <g transform="translate(131 56)"><path d="M-46 6 0-10 46 6 0 24Z" fill="#eceef3" /><path d="M-46 6V24L0 42V24ZM46 6V24L0 42V24Z" fill="#b5b9c5" /></g>
        <path d="M18 74 131 112V214L18 170Z" fill="#c8935a" />
        <path d="M244 74 131 112V214l113-44Z" fill="#ad7a43" />
        <path d="M18 74 131 112 104 140-8 100Z" fill="#dcab73" />
        <path d="M244 74 131 112l27 28L270 100Z" fill="#c69258" />
        <g transform="translate(25 122) skewY(20)"><rect width="92" height="40" rx="4" fill="#fdfaf2" /><text x="46" y="27" textAnchor="middle" fontWeight="600" fontSize="16.5" fill="#2a2520">{label}</text></g>
        {os ? <g transform="translate(168 146) skewY(-20)" style={{ color: "#5f3f1c" }}><BrandMark brand={os} size={48} color="#5f3f1c" /></g> : null}
      </svg>
    </Thing>
  );
}

/** A visitor's badge for a site the agent wants into. `photo`: the site's own icon, else who asks. */
export function BadgeArt({ site, photo }: { site: string; photo: ReactNode }) {
  const label = site.length > 15 ? `${site.slice(0, 14)}…` : site;
  return (
    <Thing width={104} height={150} dy={-14} tall>
      <svg width="104" height="150" viewBox="0 0 104 150">
        <path d="M22-40 47 46M82-40 57 46" stroke="#ff8f6b" strokeWidth="7" />
        <g className="ade-pc-lift">
          <rect x="6" y="42" width="92" height="100" rx="11" fill="#fff" />
          <rect x="40" y="48" width="24" height="5" rx="2.5" fill="#4b479b" />
          <rect x="29" y="59" width="46" height="46" rx="10" fill="#f1eef9" />
          <text x="52" y="121" textAnchor="middle" fontWeight="600" fontSize="11" fill="#1d1b29">{label}</text>
          <text x="52" y="134" textAnchor="middle" fontWeight="500" fontSize="9.5" fill="#706d80">Visitor</text>
        </g>
      </svg>
      <On x={36} y={66} size={32}>{photo}</On>
    </Thing>
  );
}

/** The sign a project hangs out on GitHub. */
export function GithubSignArt({ word }: { word: string }) {
  return (
    <Thing width={116} height={108}>
      <svg width="116" height="108" viewBox="0 0 116 108">
        <path d="M58 8 22 40M58 8l36 32" stroke="#e9e4fb" strokeWidth="2.4" />
        <circle cx="58" cy="8" r="4.5" fill="#e9e4fb" />
        <g transform="rotate(-2 58 72)" className="ade-pc-lift">
          <rect x="4" y="38" width="108" height="66" rx="11" fill="#fdf9f0" />
          <rect x="8.5" y="42.5" width="99" height="57" rx="7.5" fill="none" stroke="#24292f" strokeWidth="1.6" />
          <g transform="translate(47 48)" style={{ color: "#24292f" }}><BrandMark brand="github" size={22} /></g>
          <text x="58" y="90" textAnchor="middle" fontWeight="700" fontSize="16" fill="#24292f">{word}</text>
        </g>
      </svg>
    </Thing>
  );
}

/** The person's iPhone with the app on it: the maker's mark over the app's own name. */
export function IphoneArt({ mark, app }: { mark: ReactNode; app: string | null }) {
  const name = app && app.length > 13 ? `${app.slice(0, 12)}…` : app;
  return (
    <Thing width={84} height={146}>
      <span className="ade-pc-tilt">
        <svg width="84" height="146" viewBox="0 0 84 146" className="ade-pc-lift">
          <rect width="84" height="146" rx="19" fill="#17161f" />
          <rect x="1.2" y="1.2" width="81.6" height="143.6" rx="17.8" fill="none" stroke="#5d5a6e" strokeWidth="1.2" />
          <rect x="5" y="5" width="74" height="136" rx="14.5" fill="#f6f4ef" />
          <rect x="29" y="10" width="26" height="7.5" rx="3.75" fill="#17161f" />
          {name ? <text x="42" y="102" textAnchor="middle" fontWeight="600" fontSize="9.5" fill="#2a2733">{name}</text> : null}
          <rect x="27" y="134" width="30" height="2.6" rx="1.3" fill="#b9b4a8" />
        </svg>
        <On x={20} y={name ? 42 : 51} size={44} style={{ color: "#17161f" }}>{mark}</On>
      </span>
    </Thing>
  );
}

const POINTER = "M0 0 0 19 5 14.6 8.6 22.6 12.3 21 8.8 13.2 15.4 13.200Z";

function Pointer({ fill }: { fill: string }) {
  return <svg className="ade-pc-pointer" width="18" height="25" viewBox="-1 -1 18 25"><path d={POINTER} fill={fill} stroke="#fff" strokeWidth="1.6" strokeLinejoin="round" /></svg>;
}

const cut = (words: string, most: number) => (words.length > most ? `${cutTextAtCodePoint(words, most - 1)}…` : words);

/** A small terminal with the program that is about to run. */
function TerminalArt({ program }: { program: string | null }) {
  return (
    <Thing width={118} height={86}>
      <span className="ade-pc-tilt">
        <svg width="118" height="86" viewBox="0 0 118 86" className="ade-pc-lift">
          <rect width="118" height="86" rx="10" fill="#17161f" />
          <path d="M0 10A10 10 0 0 1 10 0H108a10 10 0 0 1 10 10V19H0Z" fill="#3b3848" />
          <g fill="#8d8a9c"><circle cx="11" cy="9.5" r="2.6" /><circle cx="19.5" cy="9.5" r="2.6" /><circle cx="28" cy="9.5" r="2.6" /></g>
          <rect x=".6" y=".6" width="116.8" height="84.8" rx="9.4" fill="none" stroke="#5d5a6e" strokeWidth="1.2" />
          <path d="M12 32.5 18 37.5 12 42.5" fill="none" stroke="#ffb93e" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" />
          {program
            ? <text x="25" y="42" fontWeight="600" fontSize="13" fill="#fbf8f1" style={{ fontFamily: "var(--font-mono, ui-monospace, monospace)" }}>{cut(program, 11)}</text>
            : <rect x="25" y="34" width="9" height="13" rx="1.5" fill="#fbf8f1" />}
          <g fill="#4b475c"><rect x="12" y="54" width="68" height="4.5" rx="2.25" /><rect x="12" y="65" width="44" height="4.5" rx="2.25" /></g>
        </svg>
      </span>
    </Thing>
  );
}

/** One sheet, 74 by 94, with its corner turned down and its own name. */
function Sheet({ name }: { name: string | null }) {
  return (
    <>
      <path d="M7 0H54L74 20V87a7 7 0 0 1-7 7H7a7 7 0 0 1-7-7V7a7 7 0 0 1 7-7Z" fill="#fbf8f1" />
      <path d="M54 0 74 20H60a6 6 0 0 1-6-6Z" fill="#d5cfc2" />
      <g fill="#ddd7ca"><rect x="11" y="16" width="30" height="4.5" rx="2.25" /><rect x="11" y="30" width="52" height="4.5" rx="2.25" /><rect x="11" y="41" width="44" height="4.5" rx="2.25" /><rect x="11" y="52" width="50" height="4.5" rx="2.25" /></g>
      {name
        ? <text x="37" y="79" textAnchor="middle" fontWeight="600" fontSize={name.length > 9 ? 9 : 11} fill="#2a2733">{cut(name, 13)}</text>
        : <rect x="11" y="63" width="36" height="4.5" rx="2.25" fill="#ddd7ca" />}
    </>
  );
}

/** A file: to read, or with the pencil that changes it. */
function PageArt({ name, pencil }: { name: string | null; pencil: boolean }) {
  return (
    <Thing width={pencil ? 98 : 74} height={94}>
      <span className="ade-pc-tilt">
        <svg width="98" height="94" viewBox="0 0 98 94" className="ade-pc-lift"><Sheet name={name} /></svg>
      </span>
      {pencil ? (
        <svg width="98" height="94" viewBox="0 0 98 94" className="ade-pc-lift-near" style={{ position: "absolute", inset: 0 }}>
          <g transform="translate(49 62) rotate(-48)">
            <path d="M0 0 12-6.5V6.5Z" fill="#f0d3a8" />
            <path d="M0 0 4.6-2.5V2.5Z" fill="#2a2733" />
            <rect x="12" y="-6.5" width="36" height="13" fill="#ffb93e" />
            <rect x="12" y="-2.2" width="36" height="4.4" fill="#ffd66b" />
            <rect x="48" y="-6.5" width="5" height="13" fill="#cfd3dd" />
            <path d="M53-6.5h4.5a4 4 0 0 1 4 4v5a4 4 0 0 1-4 4H53Z" fill="#e39a77" />
          </g>
        </svg>
      ) : null}
    </Thing>
  );
}

/** A file on its way into the bin. It hangs straight and still: this one is not a toy. */
function BinArt({ name }: { name: string | null }) {
  const id = useId();
  return (
    <Thing width={92} height={112}>
      <svg width="92" height="112" viewBox="0 0 92 112">
        <defs>
          <linearGradient id={id} x1="0" x2="1"><stop stopColor="#cfd3dd" /><stop offset=".5" stopColor="#eef0f5" /><stop offset="1" stopColor="#a9aebd" /></linearGradient>
          <clipPath id={`${id}c`}><path d="M0-20H92V62H0Z" /></clipPath>
        </defs>
        <ellipse cx="46" cy="58" rx="38" ry="7" fill="#3d414e" />
        <g clipPath={`url(#${id}c)`}><g transform="translate(9 0)" className="ade-pc-lift-near"><Sheet name={null} />{name ? <text x="37" y="50" textAnchor="middle" fontWeight="600" fontSize={name.length > 9 ? 9 : 11} fill="#2a2733" stroke="#fbf8f1" strokeWidth="5" paintOrder="stroke">{cut(name, 13)}</text> : null}</g></g>
        <g className="ade-pc-lift">
          <path d="M8 58a38 7 0 0 0 76 0l-6 46a8 8 0 0 1-8 7H22a8 8 0 0 1-8-7Z" fill={`url(#${id})`} />
          <path d="M30 74 32.5 101M46 75V102M62 74 59.5 101" stroke="#828798" strokeWidth="3" strokeLinecap="round" />
          <path d="M8 58a38 7 0 0 0 76 0" fill="none" stroke="#7f8494" strokeWidth="2.4" />
        </g>
      </svg>
    </Thing>
  );
}

/** A folder with its name on the front. */
function FolderArt({ name }: { name: string | null }) {
  return (
    <Thing width={104} height={80}>
      <span className="ade-pc-tilt">
        <svg width="104" height="80" viewBox="0 0 112 86" className="ade-pc-lift">
          <path d="M8 6H40a8 8 0 0 1 6 2.7L52 15H104a8 8 0 0 1 8 8V70H0V14A8 8 0 0 1 8 6Z" fill="#d99a2b" />
          <rect x="12" y="20" width="88" height="40" rx="4" fill="#fbf8f1" />
          <path d="M0 34a7 7 0 0 1 7-7H105a7 7 0 0 1 7 7V78a8 8 0 0 1-8 8H8a8 8 0 0 1-8-8Z" fill="#ffc65a" />
          {name ? <text x="56" y="62" textAnchor="middle" fontWeight="600" fontSize="12.5" fill="#4a3510">{cut(name, 14)}</text> : <rect x="36" y="56" width="40" height="5" rx="2.5" fill="#d99a2b" />}
        </svg>
      </span>
    </Thing>
  );
}

const HAND_OFF_TOOLS = {
  browser: (
    <>
      <rect y="8" width="122" height="84" rx="10" fill="#fbf8f1" />
      <path d="M0 18A10 10 0 0 1 10 8H112a10 10 0 0 1 10 10V26H0Z" fill="#e4dfd3" />
      <g fill="#b9b2a3"><circle cx="10" cy="17" r="2.6" /><circle cx="18" cy="17" r="2.6" /><circle cx="26" cy="17" r="2.6" /></g>
      <rect x="35" y="12.5" width="78" height="9" rx="4.5" fill="#fbf8f1" />
      <g fill="#ddd7ca"><rect x="14" y="37" width="52" height="6" rx="3" /><rect x="14" y="49" width="94" height="12" rx="4" /><rect x="14" y="67" width="38" height="12" rx="4" /></g>
    </>
  ),
  screen: (
    <>
      <path d="M50 78H72L76 96H46Z" fill="#a9aebd" />
      <rect x="38" y="93" width="46" height="5" rx="2.5" fill="#cfd3dd" />
      <rect y="6" width="122" height="76" rx="9" fill="#17161f" />
      <rect x="4.5" y="10.5" width="113" height="67" rx="5.5" fill="#6e63d9" />
      <rect x="16" y="22" width="62" height="42" rx="5" fill="#fbf8f1" />
      <path d="M16 27a5 5 0 0 1 5-5H73a5 5 0 0 1 5 5V31H16Z" fill="#e4dfd3" />
    </>
  ),
};

function HandOffPhone({ brand }: { brand: "apple" | "android" }) {
  const color = brand === "apple" ? "#17161f" : "#2f9e60";
  return (
    <g transform="translate(32 0)">
      <rect width="58" height="102" rx="14" fill="#17161f" />
      <rect x="3.5" y="3.5" width="51" height="95" rx="11" fill="#f6f4ef" />
      {brand === "apple" ? <rect x="19" y="7.5" width="20" height="5.5" rx="2.750" fill="#17161f" /> : <circle cx="29" cy="10" r="2.5" fill="#17161f" />}
      <g transform="translate(16 32)" style={{ color }}><BrandMark brand={brand} size={26} color={color} /></g>
    </g>
  );
}

/**
 * Whose turn it is on one of the chat's tools: two pointers on the drawing.
 * While the agent waits, its own is parked there and yours is on its way in;
 * once you have the tool, yours is on it and the agent's face steps aside.
 */
export function HandOffArt({ kind, held, face }: { kind: "browser" | "screen" | "ios" | "android"; held: boolean; face: ReactNode }) {
  return (
    <Thing width={122} height={104}>
      <svg width="122" height="104" viewBox="0 0 122 104" className="ade-pc-lift">
        {kind === "ios" ? <HandOffPhone brand="apple" /> : kind === "android" ? <HandOffPhone brand="android" /> : HAND_OFF_TOOLS[kind]}
      </svg>
      <span className="ade-pc-turn" data-who="agent" data-held={held || undefined}>
        <Pointer fill="#6e63d9" />
        {face ? <span className="ade-pc-turn-face">{face}</span> : <span className="ade-pc-turn-tag">Agent</span>}
      </span>
      <span className="ade-pc-turn" data-who="you" data-held={held || undefined}>
        <Pointer fill="#ffb93e" />
        <span className="ade-pc-turn-tag">You</span>
      </span>
    </Thing>
  );
}

/** A browser on the site's own address. */
function SiteArt({ host }: { host: string | null }) {
  return (
    <Thing width={122} height={104}>
      <svg width="122" height="104" viewBox="0 0 122 104" className="ade-pc-lift">
        {HAND_OFF_TOOLS.browser}
        {host ? <text x="41" y="19.5" fontWeight="600" fontSize="7.5" fill="#4a4656">{cut(host, 17)}</text> : null}
      </svg>
    </Thing>
  );
}

/** What an approval is about (`approvalAbout.ts`): the one drawing in its card's window. */
export function ApprovalArt({ about, serverName, family }: { about: ApprovalAbout; serverName: string | null; family: string | null }) {
  const label = about.label ?? null;
  switch (about.kind) {
    case "command": return <TerminalArt program={label} />;
    case "delete": return <BinArt name={label} />;
    case "edit": return <PageArt name={label} pencil />;
    case "read": return <PageArt name={label} pencil={false} />;
    case "folder": return <FolderArt name={label} />;
    case "web": return <SiteArt host={label} />;
    case "screen": return <HandOffArt kind="screen" held={false} face={null} />;
    case "app": {
      const entry = mcpCatalogueEntry(serverName);
      return <SlipArt app={entry ? <McpTile entry={entry} size={42} /> : <AppTile size={42} background="#fff" color="#3f3f46"><Plugs size={25} weight="duotone" /></AppTile>} />;
    }
    default:
      return (
        <Thing width={64} height={64}>
          <span className="ade-pc-agent ade-pc-agent-large">{family ? <ProviderLogo family={family} size={46} /> : <Robot size={36} weight="duotone" />}</span>
        </Thing>
      );
  }
}
