#!/usr/bin/env node
// The ADE Cloud account test tool and instant switches, from a terminal.
// Guide: docs/features/ade-cloud/account-test-tool.md. Routes:
// apps/account-directory/src/cloud/ownerAccounts.ts.
//
// Needs CLOUD_OWNER_TOKEN in the environment. Agents run it through ADE's
// secrets so the token is never printed:
//   ade secrets exec --env CLOUD_OWNER_TOKEN -- node scripts/cloud-owner.mjs show you@example.com
//
// Every change takes effect on the account's next read. No deploy.

const USAGE = `Usage: node scripts/cloud-owner.mjs <command> [args]

Accounts (an email, or a Clerk user id that starts with user_):
  show <account>                         the real plan, gift, bonus credits, test, what is in force, the change log
  comp <account> <plus|pro|max|off>      give a real paid plan everywhere (backup iPhones, monthly renewals,
                                         idle cleanup) at $0 with no end date by default; off takes it back like a
                                         normal downgrade. Options: --days N (optional end date), --note "why",
                                         --force (stack on an active Stripe sub), --no-email (skip welcome email)
  comp-list                              list every active gifted account and every active act-as/limits test
  bonus <account> <credits>              add never-expiring bonus credits to any account (same bucket as promo codes
                                         and referrals; credits in the account's app scale). Options: --note "why",
                                         --no-email (skip notification email)
  act-as <account> <free|plus|pro|max>   testing only: account acts as that plan (max 90 days); real-plan routes stay real
  limits <account> [--computers N] [--credits N | --hours N]
                                         its own computer limit and monthly credits this period
                                         (the iPhone draws from them; none: clear it; no option: clear both).
                                         --credits: as the account's app shows them (under Pricing v3,
                                         Plus is 1,000). --hours: old units, one Medium-hour each
                                         (10 credits under Pricing v3: --hours 50 is 500 credits)
  phone <account> <on|off>               on the ADE Cloud iPhone's beta list, or off it; not a test
                                         (a tester picks their own provider in an ADE beta app)
  tester <account> <on|off>              on the sponsored testers list (ads switch "testers")
  mac <account> <on|off>                 on the DAEX Cloud Mac's testers list (switch mac_computers "testers");
                                         off stops their Macs and keeps the drives
  mac-testers                            the Mac's testers and the emails still waiting for an account
  upstream                               DAEX Upstream: the switch, its testers, the emails still waiting, its projects,
                                         and the projects that ask to join
  upstream-tester <account> <on|off>     on DAEX Upstream's testers list (switch upstream "testers")
  upstream-project <owner/name> <on|off> approves a public GitHub project for DAEX Upstream, or takes it out.
                                         Refused when it is private, archived, or closed to issues or pull requests
  mac-template [stable|beta] [--drive <name>] [--min-version <x.y.z>]
                                         a channel's Mac template drive and DAEX release ("" clears); no channel: both
  ad-format <account> <below_reply|above_prompt|inline|switch>
                                         where this account's sponsored cards show (switch: gravity_format's)
  free-models-meter <account> <slowed|paused|reset>
                                         puts its ADE Free Models no-cards meter at that line, to see the
                                         notices; its next card request in those chats resets it
  reset <account>                        back to the real plan: every test field cleared
  ads-reset <account> [free-models]      its ads choice as a new account's: no answer, the notice not delivered,
                                         no first proof, no open ads windows; free-models: its Free Models answer too
  ledger <account> [on|off] [--note ""]  turn the background Agent Friction Ledger on or off for one account
                                         (omit on|off to inspect); takes effect across all repos & machines
  ledger-accounts                        list accounts with Agent Friction Ledger access rows
  ledger-pull [--days N] [--since <iso>] [--category C] [--status S] [--source S] [--severity S]
              [--provider P] [--os O] [--account <email|user_...>] [--limit N] [--all] [--json]
                                         pull unresolved entries by default, add --include-resolved for history
  ledger-resolve [--key <k>]... [--entry <userId>:<sessionId>:<key>]... [--before <iso>]
                 [--note "why/pr"] [--reopen]
                                         resolve or reopen matching reports, optionally restricted to older reports
  ledger-delete <user_id>                delete all stored ledger entries for one Clerk user id

Promo codes (apps/account-directory/src/cloud/promoCodes.ts; one per ad, each gives bonus DAEX Cloud credits):
  promo                                  every code: its credits, on or off, its cap, and its uses (waiting for
                                         a first DAEX Cloud use, paid, refused)
  promo <CODE> [--credits N] [--max-uses N|none]
                                         makes a code (needs --credits, as the app shows them) or changes one.
                                         A new amount changes new uses only; a code already accepted keeps its own
  promo <CODE> <on|off>                  off stops new uses at once; a code already accepted still pays

  Options for act-as and limits: --days N (how long the test lasts, default 7, at most 90),
  --note "why" (kept in the change log).

Switches:
  settings                               every switch, its deploy ceiling and what is in force
  set <key> <value> [--note "why"]       gravity_ads off|testers|all, gravity_live off|on,
                                         gravity_inference off|testers|all (ADE Free Models),
                                         free_models_fallback off|on|only (their paid fallback; only: it first),
                                         free_models_fallback_daily_usd 20|5|10|40|80 (emails you past it a UTC day, stops nobody),
                                         free_models_fallback_hard_daily_usd 40|20|50|80|100|200|500 (the most DAEX's own key spends a UTC day, every account together),
                                         free_models_fallback_account_daily_usd 3|1|2|5|10|20 (100% of one account's daily bar),
                                         free_models_gravity_weight_pct 10|0|5|20 (how much of a Gravity call's cost the bar takes),
                                         free_models_own_key off|testers|all (GPT-6.1 Terra and GPT-6.2 Sol),
                                         free_github_gate on|open (open: Free starts without GitHub or a card),
                                         unverified_daily_warn_usd 25|10|50|100 (emails you when unverified accounts cost this much in 24 h),
                                         unverified_daily_cap_usd 50|25|100|200 (closes free_github_gate at this much; reopen it by hand),
                                         pricing_v3 off|testers|all (the ad price, credit scale 10),
                                         ad_discount_pct 0-50 in steps of 5 (start 20),
                                         ad_window_minutes 5|10|15|30|45|60|90|120|240|480|720|1440 (start 60),
                                         mac_computers off|testers|all, mac_idle_stop_minutes 5|3|10|15,
                                         upstream off|testers|all,
                                         gravity_format below_reply|above_prompt|inline|split,
                                         gravity_format_split 70-20-10|80-15-5|60-25-15|50-30-20|34-33-33
                                         (under the reply - inline - above the prompt box),
                                         gravity_timed_cards off|testers|all, gravity_routed_cards off|testers|all,
                                         gravity_timed_minutes 15|5|10|20|30|45|60, gravity_card_gap_minutes 5|2|3|10|15|30,
                                         gravity_active_minutes 5|2|3|10|15|30, gravity_card_daily 60|20|30|40|90|120,
                                         gravity_routed_daily 96|24|48|72|120|144|192,
                                         resend_daily_soft_cap 50|off|10-90 in steps of 10 (welcome and campaign emails wait for
                                         the next UTC day once this many emails of any kind went out)
  ab [--days N]                          the sponsored formats' A/B scoreboard (default 14 days)
  ad-price [--days N]                    Pricing v3: ad income against what the ad price took off, by product (default 30 days)

Lifecycle emails (apps/account-directory/src/lifecycleEmail/; every campaign starts off):
  lifecycle-status                       every campaign, on or off, and its send log by outcome
  lifecycle-set <campaign> <on|off>      turns a campaign on or off (winback, no_computer_day1, no_chat_day1,
                                         no_computer_day3, weekly_digest, first_success_next_step,
                                         winback_whats_new, launch_live, no_github_day1, no_github_unlocked)
  winback <recipients.csv> [--confirm]   the win-back email for the CSV's user_id column, 50 accounts a request.
                                         A dry run unless --confirm: answers what each account would get
                                         and sends nothing. --confirm needs: lifecycle-set winback on
  launch-live [--ph-link <url>] [--confirm] [--offset N]
                                         the one-time launch letter to every eligible Clerk account, 50 a request,
                                         no holdout. A dry run unless --confirm: prints the email and the counts,
                                         sends nothing. --confirm needs --ph-link (the Product Hunt link that
                                         replaces [PH_LINK]) and: lifecycle-set launch_live on. --confirm ends
                                         with a catch-up pass and exits 1 if any account is still failed or
                                         waiting. --offset resumes a stopped run at that page. A re-run never
                                         emails anyone twice and retries a failed send from 10 minutes to 12 hours later
  no-github-unlocked [--confirm]         the one-time "No GitHub needed" letter to the Free accounts the old GitHub
                                         rule stopped and that never came back, 50 a request, no holdout. A dry run
                                         unless --confirm: prints the email and how many would get it, sends nothing.
                                         --confirm needs: lifecycle-set no_github_unlocked on. While free_github_gate
                                         isn't open, or new computers are paused, it sends nothing and the accounts
                                         wait. Ends as launch-live does

Environment: CLOUD_OWNER_TOKEN (required), ADE_ACCOUNT_ORIGIN (default https://account.ade-app.dev).`;

const origin = (process.env.ADE_ACCOUNT_ORIGIN || "https://account.ade-app.dev").replace(/\/+$/, "");
// The owner token goes only over HTTPS, or plain HTTP to this machine (a local Worker).
{
  let url;
  try {
    url = new URL(origin);
  } catch {
    console.error(`ADE_ACCOUNT_ORIGIN is not a URL: ${origin}`);
    process.exit(1);
  }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    console.error("ADE_ACCOUNT_ORIGIN must be https://, or http:// to localhost, so the owner token is never sent in the clear.");
    process.exit(1);
  }
}
const token = process.env.CLOUD_OWNER_TOKEN?.trim();

/** Ends the run with its message alone. Not `process.exit()`: right after a request that crashes Node on Windows. */
class Stop extends Error {}
process.on("uncaughtException", (error) => {
  console.error(error instanceof Stop ? error.message : error);
  process.exitCode = 1;
});
function fail(message) {
  throw new Stop(message);
}

/** The run is over and something is still open. */
function endUnfinished(message) {
  console.error(message);
  process.exitCode = 1;
}

/** The options each command takes; any other is refused before a request goes. */
const COMMAND_OPTIONS = {
  comp: ["days", "note", "force", "no-email"],
  bonus: ["note", "no-email"],
  "act-as": ["days", "note"],
  limits: ["computers", "credits", "hours", "days", "note"],
  set: ["note"],
  ab: ["days"],
  "ad-price": ["days"],
  "mac-template": ["drive", "min-version"],
  winback: ["confirm"],
  "launch-live": ["confirm", "ph-link", "offset"],
  "no-github-unlocked": ["confirm"],
  ledger: ["note"],
  promo: ["credits", "max-uses"],
  "ledger-pull": ["days", "since", "category", "status", "source", "severity", "provider", "os", "account", "limit", "all", "json", "include-resolved"],
  "ledger-resolve": ["key", "entry", "before", "note", "reopen"],
};
/** Options that take no value. */
const FLAG_OPTIONS = new Set(["confirm", "all", "json", "include-resolved", "reopen", "force", "no-email"]);

function readOptions(command, args) {
  const allowed = COMMAND_OPTIONS[command] ?? [];
  const options = {};
  const rest = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (!arg.startsWith("--")) {
      rest.push(arg);
      continue;
    }
    if (!allowed.includes(arg.slice(2))) fail(`${command ?? "This command"} takes no ${arg}.\n\n${USAGE}`);
    if (FLAG_OPTIONS.has(arg.slice(2))) {
      options[arg.slice(2)] = true;
      continue;
    }
    const value = args[index + 1];
    if (value === undefined || value.startsWith("--")) fail(`${arg} needs a value.\n\n${USAGE}`);
    if (command === "ledger-resolve" && (arg === "--key" || arg === "--entry")) {
      (options[arg.slice(2)] ??= []).push(value);
    } else {
      options[arg.slice(2)] = value;
    }
    index += 1;
  }
  return { options, rest };
}

function whole(name, value) {
  if (value === undefined) return undefined;
  if (value === "none" || value === "null") return null;
  const number = Number(value);
  if (!Number.isInteger(number) || number < 0) fail(`--${name} is a whole number, or none.`);
  return number;
}

const accountRef = (value) => {
  if (!value) fail(`Name an account.\n\n${USAGE}`);
  return value.includes("@") ? { email: value } : { userId: value };
};

async function call(path, body) {
  if (!token) fail("CLOUD_OWNER_TOKEN is not set. Run it as: ade secrets exec --env CLOUD_OWNER_TOKEN -- node scripts/cloud-owner.mjs …");
  const response = await fetch(`${origin}/cloud/owner/${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = text;
  }
  if (!response.ok) fail(`${response.status}: ${typeof parsed === "object" ? parsed?.error?.message ?? text : text}`);
  return parsed;
}

/** Outcomes that a run of the same command minutes later can still change. */
const OPEN_OUTCOME = /^(failed|retry_later)|^skipped:already_(failed|sending)$/;
/** Held back by the email limit; a second try can ask about it again (frequency_cap). */
const CAPPED = /^skipped:(already_skipped_cap|frequency_cap)$/;
const GAVE_UP = /^skipped:already_gave_up$/;
/** How many accounts ended with an outcome like `pattern`. */
const tally = (outcomes, pattern) => [...outcomes.values()].filter((outcome) => pattern.test(outcome)).length;
/** What is still open after both passes. The run ends with 1 while the same command can still reach someone. */
function endCampaign(outcomes) {
  const [open, capped, gaveUp] = [OPEN_OUTCOME, CAPPED, GAVE_UP].map((pattern) => tally(outcomes, pattern));
  if (gaveUp) console.log(`${gaveUp} accounts are not tried again: 3 tries failed, or the last one is over 12 hours old and may have gone out.`);
  if (capped) endUnfinished(`${capped} accounts got another DAEX email in the last days. Run the same command again in 3 days to reach them.`);
  if (open) endUnfinished(`${open} accounts did not get it yet (failed or waiting). Run the same command again in 10 minutes; nobody gets it twice.`);
  if (!capped && !open) console.log("Done: there is nobody left to send it to.");
}

/**
 * One pass of an owner campaign that pages, from `start`. `outcomes` gets
 * each account's last outcome of this run; one that got the email keeps `sent`.
 * `cursor` is the page's name in the request ("offset" or "after"), `nextKey`
 * the next one's in the answer.
 */
async function campaignPass({ campaign, body = {}, outcomes, cursor, nextKey, start, label, preview, resume }) {
  if (!token) fail("CLOUD_OWNER_TOKEN is not set. Run it as: ade secrets exec --env CLOUD_OWNER_TOKEN -- node scripts/cloud-owner.mjs …");
  const totals = {};
  let listed = 0;
  for (let page = start; page !== null;) {
    const response = await fetch(`${origin}/cloud/owner/lifecycle`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ action: "send", campaign, ...body, ...(page === undefined ? {} : { [cursor]: page }) }),
    }).catch(() => null);
    const answer = response ? await response.json().catch(() => null) : null;
    if (!response?.ok || !answer?.ok) {
      fail(`Stopped after ${listed} accounts (${label}): ${response?.status ?? "unreachable"} ${answer?.error?.message ?? ""}\n${resume(page)}`);
    }
    if (preview && answer.preview) {
      console.log(`Campaign ${answer.campaign} ${answer.enabled ? "on" : "off"} · sender ${answer.sender} · from ${answer.from} · holdout ${answer.holdout ? "on" : "off"}`);
      console.log(`\nSubject: ${answer.preview.subject}\n\n${answer.preview.text}\n`);
      if (answer.preview.html) {
        const links = [...new Set([...answer.preview.html.matchAll(/href="([^"]+)"/g)].map((match) => match[1].replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&")))];
        console.log(`HTML: ${(Buffer.byteLength(answer.preview.html) / 1024).toFixed(1)} KB, links to:\n${links.map((link) => `  ${link}`).join("\n")}\n`);
      }
    }
    for (const [key, value] of Object.entries(answer.summary)) totals[key] = (totals[key] ?? 0) + value;
    for (const { userId, result, reason } of answer.recipients) {
      if (outcomes.get(userId) !== "sent") outcomes.set(userId, reason ? `${result}:${reason}` : result);
    }
    // A cohort that ends on a full page has an empty one after it.
    if (answer.listed) console.log(`  ${label} · accounts ${listed + 1} to ${listed + answer.listed}: ${Object.entries(answer.summary).map(([key, value]) => `${key} ${value}`).join(", ")}`);
    listed += answer.listed;
    page = answer[nextKey] ?? null;
  }
  console.log(`${label}: ${listed} accounts read`);
  console.table(Object.entries(totals).sort().map(([outcome, accounts]) => ({ outcome, accounts })));
}

const when = (ms) => (ms ? new Date(ms).toISOString().replace("T", " ").slice(0, 16) + " UTC" : "never");

const count = (value) => Number(value).toLocaleString("en-US");

function printAccount({ account, warnings = [] }) {
  // Credits in the scale the account's DAEX app shows (10 under Pricing v3); an older server answers old units only.
  const scale = account.creditScale ?? 1;
  const credits = (part, key) => count(part[key === "used" ? "usedCredits" : "credits"] ?? part[key === "used" ? "usedHours" : "hours"]);
  const realPlan = account.real.effectivePlan ?? account.real.plan;
  const stripeLabel = account.real.stripeStatus ? `${account.real.plan} (${account.real.stripeStatus})` : "none";
  const lines = [
    `${account.email ?? account.userId} (${account.userId})`,
    `  Credits:    ${scale > 1 ? `Pricing v3 scale (x${scale}), as a current DAEX app shows them; an app before Pricing v3 shows a tenth` : "the old scale (Pricing v3 doesn't reach this account)"}`,
    `  Real plan:  ${realPlan} · ${account.real.computers} computers · ${credits(account.real)} credits this period · Stripe ${stripeLabel}`,
    account.comp
      ? `  Gifted:     ${account.comp.plan} · ${account.comp.until ? `ends ${when(account.comp.until)}` : "no end date"}${account.comp.note ? ` · "${account.comp.note}"` : ""}`
      : "  Gifted:     none",
    ...(account.bonus
      ? [`  Bonus:      ${count(account.bonus.leftCredits ?? account.bonus.leftHours)} credits left (${count(account.bonus.grantedCredits ?? account.bonus.grantedHours)} granted, never expire)`]
      : []),
    account.test
      ? `  Test:       ${[account.test.plan && `acts as ${account.test.plan}`, account.test.computers != null && `${account.test.computers} computers`, account.test.hours != null && `${credits(account.test)} credits`].filter(Boolean).join(" · ")} · ends ${when(account.test.until)}${account.test.note ? ` · "${account.test.note}"` : ""}`
      : "  Test:       none",
    `  iPhone:     ${account.phone.access}${account.phone.listed ? ` · beta list (provider: ${account.phone.listed})` : " · not on the beta list"} · ${account.phone.usedMinutes} minutes used, from credits (about ${account.phone.minutesLeft} left)`,
    `  In force:   ${account.inForce.plan} · ${account.inForce.computers} computers · ${credits(account.inForce)} credits (${credits(account.inForce, "used")} used) · Small ${account.inForce.smallUsesHours ? "uses credits" : "unlimited"}`,
    `  Sponsored:  switch ${account.sponsored.mode} · ${account.sponsored.tester ? "on the testers list" : "not a tester"} · answer ${account.sponsored.consent ?? "never asked"} · format ${account.sponsored.format ?? "the switch's"}`,
  ];
  // An older server answers no `freeModels`.
  if (account.freeModels) {
    const fm = account.freeModels;
    lines.push(`  Free models: switch ${fm.mode} · ${fm.locked ? `locked (${fm.locked})` : "unlocked"} · ${fm.throttle ?? "running"} · ${fm.callsSinceCard} calls, ${fm.inputTokensSinceCard} input tokens since the last card request · $${((fm.ownKeyMicrosNoCard ?? 0) / 1e6).toFixed(2)} on DAEX's own key with no ad asked for · ${fm.noAdRequests ?? 0} card requests in a row with no ad`);
  }
  if (account.log.length) {
    lines.push("  Changes:");
    for (const row of account.log) lines.push(`    ${when(row.at)}  ${row.action}  ${JSON.stringify(row.detail)}`);
  }
  for (const warning of warnings) lines.push(`  WARNING:    ${warning}`);
  console.log(lines.join("\n"));
}

function printSettings({ settings, ceilings, inForce }) {
  for (const key of Object.keys(settings)) {
    const ceiling = ceilings[key] ? ` (deploy ceiling ${ceilings[key]})` : "";
    console.log(`${key.padEnd(22)} set ${String(settings[key]).padEnd(8)} in force ${inForce[key]}${ceiling}`);
  }
}

const [command, ...args] = process.argv.slice(2);
const { options, rest } = readOptions(command, args);
const test = () => ({ ...(options.days ? { days: whole("days", options.days) } : {}), ...(options.note ? { note: options.note } : {}) });

switch (command) {
  case "show":
    printAccount(await call("account", accountRef(rest[0])));
    break;
  case "comp": {
    const target = rest[1];
    if (!["plus", "pro", "max", "off"].includes(target)) fail(`comp takes plus, pro, max or off.\n\n${USAGE}`);
    const compDays = options.days !== undefined ? whole("days", options.days) : undefined;
    if (compDays === 0) fail("--days must be at least 1.");
    printAccount(await call("account", {
      ...accountRef(rest[0]),
      comp: target === "off" ? null : target,
      ...(compDays !== undefined ? { compDays } : {}),
      ...(options.note ? { note: options.note } : {}),
      ...(options.force ? { force: true } : {}),
      ...(options["no-email"] ? { sendEmail: false } : {}),
    }));
    break;
  }
  case "comp-list": {
    const result = await call("comps", {});
    const comps = result.comps ?? [];
    const tests = result.tests ?? [];
    if (!comps.length) {
      console.log("No active gifted accounts.");
    } else {
      console.log(`Gifted accounts (${comps.length}${result.compsTruncated ? "+; showing first 200" : ""}):`);
      console.table(comps.map((row) => ({
        user: row.userId,
        plan: row.plan,
        stripe: row.stripeStatus ? `${row.stripePlan} (${row.stripeStatus})` : "none",
        used: `${count(row.usedCredits)} / ${count(row.includedCredits)}`,
        bonus: count(row.bonusCredits),
        ends: row.until ? when(row.until) : "never",
        note: row.note ?? "-",
      })));
    }
    if (tests.length) {
      console.log(`\nActive act-as / limits tests (${tests.length}${result.testsTruncated ? "+; showing first 200" : ""}):`);
      console.table(tests.map((row) => ({
        user: row.userId,
        real: row.compPlan ? `${row.compPlan} (gifted)` : row.stripePlan,
        test: [row.testPlan && `acts as ${row.testPlan}`, row.computers != null && `${row.computers} computers`, row.credits != null && `${count(row.credits)} credits`].filter(Boolean).join(" · "),
        ends: when(row.until),
        note: row.note ?? "-",
      })));
    }
    break;
  }
  case "bonus": {
    const raw = rest[1];
    const amount = raw && /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
    if (!Number.isSafeInteger(amount) || amount < 1) fail(`bonus takes an account and a positive whole number of credits.\n\n${USAGE}`);
    printAccount(await call("account", {
      ...accountRef(rest[0]),
      bonusCredits: amount,
      ...(options.note ? { note: options.note } : {}),
      ...(options["no-email"] ? { sendEmail: false } : {}),
    }));
    break;
  }
  case "act-as": {
    const plan = rest[1];
    if (!["free", "plus", "pro", "max"].includes(plan)) fail(`act-as takes free, plus, pro or max.\n\n${USAGE}`);
    printAccount(await call("account", { ...accountRef(rest[0]), plan, ...test() }));
    break;
  }
  case "limits": {
    const computers = whole("computers", options.computers);
    const hours = whole("hours", options.hours);
    const credits = whole("credits", options.credits);
    if (hours !== undefined && credits !== undefined) fail(`limits takes --credits or --hours, not both.\n\n${USAGE}`);
    const given = computers !== undefined || hours !== undefined || credits !== undefined;
    printAccount(await call("account", {
      ...accountRef(rest[0]),
      computers: given ? computers : null,
      // Credits as the app shows them, or old units; no option clears the test's credits.
      ...(credits !== undefined ? { credits } : { hours: given ? hours : null }),
      ...test(),
    }));
    break;
  }
  case "phone": {
    if (!["on", "off"].includes(rest[1])) fail(`phone takes on or off.\n\n${USAGE}`);
    printAccount(await call("account", { ...accountRef(rest[0]), phone: rest[1] }));
    break;
  }
  case "ad-format": {
    const formats = ["below_reply", "above_prompt", "inline", "switch"];
    if (!formats.includes(rest[1])) fail(`ad-format takes ${formats.join(", ")}.\n\n${USAGE}`);
    printAccount(await call("account", { ...accountRef(rest[0]), adFormat: rest[1] === "switch" ? null : rest[1] }));
    break;
  }
  case "free-models-meter": {
    if (!["slowed", "paused", "reset"].includes(rest[1])) fail(`free-models-meter takes slowed, paused or reset.\n\n${USAGE}`);
    printAccount(await call("account", { ...accountRef(rest[0]), freeModelsMeter: rest[1] }));
    break;
  }
  case "tester": {
    if (rest[1] !== "on" && rest[1] !== "off") fail(`tester takes on or off.\n\n${USAGE}`);
    printAccount(await call("account", { ...accountRef(rest[0]), tester: rest[1] === "on" }));
    break;
  }
  case "mac": {
    if (rest[1] !== "on" && rest[1] !== "off") fail(`mac takes on or off.\n\n${USAGE}`);
    console.log(JSON.stringify(await call("mac-testers", { ...accountRef(rest[0]), enabled: rest[1] === "on" }), null, 2));
    break;
  }
  case "mac-template": {
    const change = rest[0] ? { channel: rest[0], ...(options.drive !== undefined ? { drive: options.drive } : {}), ...(options["min-version"] !== undefined ? { minVersion: options["min-version"] } : {}) } : {};
    const answer = await call("mac-template", change);
    console.table(Object.entries(answer.channels).map(([channel, value]) => ({ channel, drive: value.drive ?? "-", "min version": value.minVersion ?? "-" })));
    break;
  }
  case "mac-testers": {
    const list = await call("mac-testers", {});
    console.log(`Switch mac_computers in force: ${list.mode}`);
    console.table(list.users.map((user) => ({ user: user.user_id, email: user.email ?? "-", added: new Date(user.added_at).toISOString() })));
    if (list.pending.length) console.table(list.pending.map((entry) => ({ waiting: entry.email, added: new Date(entry.added_at).toISOString() })));
    break;
  }
  case "upstream": {
    const list = await call("upstream", {});
    console.log(`Switch upstream in force: ${list.mode}`);
    const added = (at) => new Date(at).toISOString();
    console.table(list.projects.map((row) => ({ project: row.repo, started: row.started, merged: row.merged, added: added(row.added_at) })));
    console.table(list.users.map((user) => ({ user: user.user_id, email: user.email ?? "-", added: added(user.added_at) })));
    if (list.pending.length) console.table(list.pending.map((entry) => ({ waiting: entry.email, added: added(entry.added_at) })));
    const asking = (list.asking ?? []).filter((entry) => entry.found_at !== null);
    const coming = (list.asking ?? []).filter((entry) => entry.found_at === null);
    if (asking.length) console.table(asking.map((entry) => ({ "asks to join": entry.repo, asked: added(entry.asked_at) })));
    if (coming.length) console.table(coming.map((entry) => ({ "no file yet": entry.repo, asked: added(entry.asked_at) })));
    break;
  }
  case "upstream-tester": {
    if (rest[1] !== "on" && rest[1] !== "off") fail(`upstream-tester takes on or off.\n\n${USAGE}`);
    console.log(JSON.stringify(await call("upstream", { ...accountRef(rest[0]), enabled: rest[1] === "on" }), null, 2));
    break;
  }
  case "upstream-project": {
    if (!rest[0]?.includes("/") || (rest[1] !== "on" && rest[1] !== "off")) fail(`upstream-project takes owner/name, then on or off.\n\n${USAGE}`);
    console.log(JSON.stringify(await call("upstream", { repo: rest[0], enabled: rest[1] === "on" }), null, 2));
    break;
  }
  case "promo": {
    if (rest[1] !== undefined && !["on", "off"].includes(rest[1])) fail(`promo takes a code, then on or off.\n\n${USAGE}`);
    const credits = whole("credits", options.credits);
    if (credits === null) fail("--credits is a whole number.");
    const maxUses = whole("max-uses", options["max-uses"]);
    const change = {
      ...(credits !== undefined ? { credits } : {}),
      ...(maxUses !== undefined ? { maxUses } : {}),
      ...(rest[1] ? { enabled: rest[1] === "on" } : {}),
    };
    if (!rest[0] && Object.keys(change).length) fail(`Name the code to change.\n\n${USAGE}`);
    if (rest[0] && !Object.keys(change).length) fail(`Say what to change on ${rest[0]}: on, off, --credits or --max-uses.\n\n${USAGE}`);
    const { codes } = await call("promo", rest[0] ? { code: rest[0], ...change } : {});
    console.table(codes.map((code) => ({
      code: code.code,
      credits: code.credits,
      on: code.enabled ? "on" : "off",
      "max uses": code.maxUses ?? "no cap",
      waiting: code.waiting,
      paid: code.paid,
      refused: code.refused,
    })));
    break;
  }
  case "reset":
    printAccount(await call("account", { ...accountRef(rest[0]), reset: true }));
    break;
  case "ads-reset": {
    if (rest[1] !== undefined && rest[1] !== "free-models") fail(`ads-reset takes only free-models after the account.\n\n${USAGE}`);
    printAccount(await call("account", { ...accountRef(rest[0]), adsReset: rest[1] === "free-models" ? "ads_and_free_models" : "ads" }));
    break;
  }
  case "settings":
    printSettings(await call("settings", {}));
    break;
  case "ad-price": {
    const days = options.days === undefined ? undefined : Number(options.days);
    if (days !== undefined && !Number.isInteger(days)) fail("--days is a whole number.");
    const report = await call("ad-price", days === undefined ? {} : { days });
    const money = (micros) => (micros == null ? "-" : `$${(micros / 1_000_000).toFixed(2)}`);
    console.log(`pricing_v3 ${report.mode} · ${report.discountPct}% off · window ${report.windowMinutes} min · last ${report.days} days (since ${report.since}) · ad income ${money(report.incomeMicros)}`);
    console.table(report.products.map((row) => ({
      product: row.product,
      replies: row.replies,
      messages: row.messages,
      "ad hours": row.adHours ?? "-",
      "full hours": row.fullHours ?? "-",
      "credits off": row.discountMilli / 100,
      "discount worth": money(row.discountMicros),
      "ad income (share)": money(row.incomeMicros),
    })));
    break;
  }
  case "ab": {
    const days = options.days === undefined ? undefined : Number(options.days);
    if (days !== undefined && !Number.isInteger(days)) fail("--days is a whole number.");
    const report = await call("ab", days === undefined ? {} : { days });
    const pct = (value) => (value == null ? "-" : `${(value * 100).toFixed(1)}%`);
    console.log(`Format switch: ${report.format} · split ${report.split} (under the reply - inline - above the prompt box) · last ${report.days} days (since ${report.since})`);
    console.table(report.arms.map((arm) => ({
      format: arm.name,
      weight: `${arm.weight}%`,
      accounts: arm.accounts,
      "said yes": arm.granted,
      "said no": arm.declined,
      asked: arm.requests,
      filled: arm.fills,
      "fill rate": pct(arm.fillRate),
      "2nd asked": arm.retries ?? 0,
      "2nd filled": arm.retryFills ?? 0,
      hidden: arm.hides,
      "hidden/card": pct(arm.hidesPerCard),
      views: arm.gravity?.impressions ?? "-",
      clicks: arm.gravity?.clicks ?? "-",
      CTR: pct(arm.gravity?.ctr),
      revenue: arm.gravity ? `$${arm.gravity.revenue.toFixed(2)}` : "-",
    })));
    if (!report.gravityReadable) console.log("Gravity's placement report couldn't be read: views, clicks and revenue are missing.");
    break;
  }
  case "lifecycle-status": {
    const status = await call("lifecycle", { action: "status" });
    console.log(`Sender: ${status.sender}`);
    console.table(status.campaigns.map((campaign) => ({
      campaign: campaign.id,
      category: campaign.category,
      trigger: campaign.trigger,
      on: campaign.enabled ? "on" : "off",
      log: Object.entries(campaign.rows).map(([outcome, rows]) => `${outcome} ${rows}`).join(", ") || "-",
    })));
    break;
  }
  case "lifecycle-set": {
    if (!rest[0] || !["on", "off"].includes(rest[1])) fail(`lifecycle-set takes a campaign and on or off.\n\n${USAGE}`);
    console.log(JSON.stringify(await call("lifecycle", { action: "set", campaign: rest[0], enabled: rest[1] === "on" })));
    break;
  }
  case "winback": {
    if (!rest[0]) fail(`winback takes the recipients CSV.\n\n${USAGE}`);
    const { readFileSync } = await import("node:fs");
    const [header = "", ...lines] = readFileSync(rest[0], "utf8").split(/\r?\n/).filter(Boolean);
    const column = header.split(",").indexOf("user_id");
    if (column < 0) fail("The CSV has no user_id column.");
    // Clerk ids are letters, digits and _, so the column is never quoted.
    const userIds = [...new Set(lines.map((line) => line.split(",")[column]?.trim()).filter((id) => /^user_[A-Za-z0-9]+$/.test(id ?? "")))];
    const confirm = options.confirm === true;
    console.log(`${confirm ? "SENDING" : "Dry run (nothing is sent)"}: ${userIds.length} accounts`);
    const totals = {};
    let paused = null;
    for (let index = 0; index < userIds.length && !paused; index += 50) {
      const answer = await call("lifecycle", { action: "send", campaign: "winback", userIds: userIds.slice(index, index + 50), confirm });
      if (index === 0) console.log(`Campaign ${answer.enabled ? "on" : "off"} · sender ${answer.sender}`);
      for (const recipient of answer.recipients) console.log(`  ${recipient.userId}  ${recipient.result}${recipient.reason ? ` (${recipient.reason})` : ""}`);
      for (const [key, value] of Object.entries(answer.summary)) totals[key] = (totals[key] ?? 0) + value;
      paused = answer.paused ?? null;
    }
    console.table(Object.entries(totals).map(([outcome, accounts]) => ({ outcome, accounts })));
    if (paused) endUnfinished(`Stopped before the end of the list (${paused}). Run the same command again after midnight UTC; nobody gets it twice.`);
    break;
  }
  case "launch-live": {
    const confirm = options.confirm === true;
    const phLink = options["ph-link"];
    if (confirm && (!phLink || phLink.includes("PH_LINK"))) fail("--confirm needs --ph-link <the Product Hunt link>.");
    const outcomes = new Map();
    const pass = (start, label, preview = false) => campaignPass({
      campaign: "launch_live", outcomes, body: { confirm, ...(phLink ? { phLink } : {}) }, cursor: "offset", nextKey: "nextOffset", start, label, preview,
      resume: (offset) => `Resume with the same command and --offset ${offset}.`,
    });
    console.log(confirm ? "SENDING the launch letter" : "Dry run (nothing is sent)");
    await pass(whole("offset", options.offset) ?? 0, "pass 1", true);
    if (confirm) {
      // Offset pages shift when an account is deleted mid-run: one more pass from the start reaches
      // anyone that skipped. Accounts already settled cost one database read and get nothing.
      await pass(0, "catch-up");
      endCampaign(outcomes);
    }
    break;
  }
  case "no-github-unlocked": {
    const confirm = options.confirm === true;
    const outcomes = new Map();
    const pass = (label, preview = false) => campaignPass({
      campaign: "no_github_unlocked", outcomes, body: { confirm }, cursor: "after", nextKey: "nextAfter", start: undefined, label, preview,
      resume: () => "Run the same command again: nobody gets it twice.",
    });
    console.log(confirm ? "SENDING the No GitHub needed letter" : "Dry run (nothing is sent)");
    const sentNow = () => tally(outcomes, /^sent$/);
    /** Whether the owner's own switches make the letter untrue now, and says which. */
    const isHeldBack = () => {
      const held = [[/^retry_later:github_gate_closed$/, "free_github_gate isn't open"], [/^retry_later:creates_paused$/, "new cloud computers are paused (CLOUD_CREATES_PAUSED)"]]
        .find(([reason]) => tally(outcomes, reason));
      if (held) endUnfinished(`${tally(outcomes, held[0])} accounts wait: ${held[1]}, so the letter would be untrue. ${sentNow() ? `${sentNow()} got it before that.` : "Nothing was sent."}`);
      return held !== undefined;
    };
    await pass("pass 1", true);
    if (isHeldBack()) break;
    if (!confirm) {
      console.log(`Eligible now: ${tally(outcomes, /^would_send$/)} accounts would get this email.`);
      break;
    }
    // A second pass sends to anyone Clerk couldn't answer for, and says what is still open.
    await pass("catch-up");
    const already = tally(outcomes, /^skipped:already_sent$/);
    const skipped = tally(outcomes, /^skipped:(?!already_(sent|failed|sending|gave_up)$)/);
    console.log(`This run: sent ${sentNow()}, skipped ${skipped}, failed or waiting ${tally(outcomes, OPEN_OUTCOME)}.${already ? ` ${already} already had it.` : ""}`);
    if (!isHeldBack()) endCampaign(outcomes);
    break;
  }
  case "ledger": {
    if (!rest[0]) fail(`ledger takes an account and optional on|off.\n\n${USAGE}`);
    const toggle = rest[1];
    if (toggle !== undefined && toggle !== "on" && toggle !== "off") {
      fail(`ledger toggle must be on or off.\n\n${USAGE}`);
    }
    const result = await call("ledger", {
      action: "set_account",
      ...accountRef(rest[0]),
      ...(toggle !== undefined ? { enabled: toggle === "on" } : {}),
      ...(options.note ? { note: options.note } : {}),
    });
    for (const row of result.accounts ?? []) {
      console.log(`${row.userId}  ledger=${row.enabled ? "on" : "off"}  updated=${when(row.updatedAt)}${row.note ? `  note="${row.note}"` : ""}`);
    }
    break;
  }
  case "ledger-accounts": {
    const result = await call("ledger", { action: "list_accounts" });
    const rows = result.accounts ?? [];
    if (!rows.length) {
      console.log("No accounts have ledger rows yet.");
    } else {
      for (const row of rows) {
        console.log(`${row.userId}  ${row.enabled ? "on " : "off"}  updated=${when(row.updatedAt)}${row.note ? `  note="${row.note}"` : ""}`);
      }
    }
    break;
  }
  case "ledger-resolve": {
    if (rest.length || !(options.key || options.entry || options.before)) {
      fail("ledger-resolve requires --key, --entry or --before and takes no positional arguments.");
    }
    const entries = options.entry?.map(value => {
      // Session ids can themselves contain colons.
      const match = /^([^:]+):(.+):([^:]+)$/.exec(value);
      if (!match) fail("--entry requires userId:sessionId:key.");
      return { userId: match[1], sessionId: match[2], key: match[3] };
    });
    const result = await call("ledger", {
      action: "resolve", keys: options.key, entries, before: options.before, note: options.note, reopen: options.reopen,
    });
    console.log(`Updated ${result.updated} ledger entries to ${result.status}.`);
    break;
  }
  case "ledger-pull": {
    let since;
    if (options.since) {
      const parsed = /^\d+$/.test(options.since) ? Number(options.since) : Date.parse(options.since);
      if (!Number.isFinite(parsed) || parsed <= 0) fail(`--since must be an ISO timestamp or epoch ms: ${options.since}`);
      since = parsed;
    }
    const days = options.days !== undefined ? whole("days", options.days) : (since === undefined ? 7 : undefined);
    const limit = options.limit !== undefined ? whole("limit", options.limit) : 100;
    const baseBody = {
      action: "pull",
      includeResolved: options["include-resolved"],
      ...(since !== undefined ? { since } : {}),
      ...(days !== undefined ? { days } : {}),
      ...(options.category ? { category: options.category } : {}),
      ...(options.status ? { status: options.status } : {}),
      ...(options.source ? { source: options.source } : {}),
      ...(options.severity ? { severity: options.severity } : {}),
      ...(options.provider ? { provider: options.provider } : {}),
      ...(options.os ? { os: options.os } : {}),
      ...(options.account ? accountRef(options.account) : {}),
      limit,
    };
    const allEntries = [];
    let cursor = null;
    do {
      const page = await call("ledger", { ...baseBody, ...(cursor ? { cursor } : {}) });
      allEntries.push(...(page.entries ?? []));
      cursor = options.all === true ? (page.nextCursor ?? null) : null;
    } while (cursor);
    if (options.json === true) {
      console.log(JSON.stringify({ entries: allEntries, count: allEntries.length }, null, 2));
    } else if (!allEntries.length) {
      console.log("No ledger entries matched.");
    } else {
      for (const entry of allEntries) {
        const meta = [entry.category, entry.severity, entry.status, entry.provider, entry.os, entry.daexVersion].filter(Boolean).join(" · ");
        console.log(`[${when(entry.updatedAt)}] (${meta}) ${entry.surface} — ${entry.key} (x${entry.hitCount})`);
        console.log(`  ${entry.summary}`);
        if (entry.resolvedAt) console.log(`  resolved: ${when(entry.resolvedAt)} ${entry.resolvedNote ?? ""}`);
        if (entry.wish) console.log(`  wish: ${entry.wish}`);
        if (entry.userSentiment) console.log(`  sentiment: ${entry.userSentiment}`);
        if (entry.commandOrError) console.log(`  cmd/err: ${entry.commandOrError}`);
        console.log(`  user=${entry.userId} session=${entry.sessionId}${entry.machineKey ? ` machine=${entry.machineKey}` : ""}`);
      }
      console.log(`\nTotal: ${allEntries.length} entries`);
    }
    break;
  }
  case "ledger-delete": {
    if (!rest[0]) fail(`ledger-delete takes a Clerk user id.\n\n${USAGE}`);
    const result = await call("ledger", { action: "delete_account", userId: rest[0] });
    console.log(`Deleted ${result.deleted ?? 0} ledger entries for ${result.userId}.`);
    break;
  }
  case "set":
    if (!rest[0] || !rest[1]) fail(`set takes a key and a value.\n\n${USAGE}`);
    printSettings(await call("settings", { key: rest[0], value: rest[1], ...(options.note ? { note: options.note } : {}) }));
    break;
  default:
    console.log(USAGE);
    process.exit(command ? 1 : 0);
}
