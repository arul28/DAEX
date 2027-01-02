import { useEffect, useState } from "react";
import { Container } from "../../components/Container";
import { Page } from "../../components/Page";
import { Reveal } from "../../components/Reveal";
import { useDocumentTitle } from "../../lib/useDocumentTitle";
import {
  isMarketingAnalyticsEnabled,
  onMarketingAnalyticsPreferenceChange,
  setMarketingAnalyticsEnabled,
} from "../../lib/marketingAnalyticsBrowser";

/**
 * The date of the latest change. When it changes, also change
 * `PRIVACY_POLICY_VERSION` in `apps/desktop/src/shared/legalLinks.ts` and
 * `PrivacyPolicyNotice.version` in `apps/ios/ADE/App/ContentView.swift`, so the
 * apps show their one-time "We updated our Privacy Policy" notice again, and add
 * a dated entry to `changelog` below. A second change on the same date keeps
 * this date and adds `.2`, `.3` to those two versions.
 */
const LAST_UPDATED = "January 3, 2027";
/** Also the security contact on `/security`. */
export const CONTACT_EMAIL = "arulsharma1028@gmail.com";

type Section = {
  title: string;
  /** The section's anchor (`/privacy#<id>`), for links from the apps. */
  id: string;
  body: Array<string | { list: string[] }>;
  analyticsControl?: boolean;
};

/** Ads (Gravity). The apps link to `/privacy#sponsored` from every ad and the consent prompt; keep the id. */
const sponsoredSection: Section = {
  id: "sponsored",
  title: "Ads in DAEX Cloud chats and CLI sessions",
  body: [
    "A chat uses DAEX Cloud when it runs on a DAEX Cloud computer (Linux or Mac), uses a DAEX Cloud iPhone, uses a DAEX Free Model, or made a lane that runs on a DAEX Cloud computer, on any of your computers. For accounts that have ads on, DAEX works with Gravity (IRIS Inc., trygravity.com), its ad partner, to show ads in chats that use DAEX Cloud, in the DAEX apps (desktop, the web app, and iPhone and iPad). An ad is labeled \u201cSponsored\u201d and shows under a finished reply, above the prompt box, or at the end of the reply, one at a time. During a long reply, one may show above the prompt box every few minutes, and a chat that made a lane on a DAEX Cloud computer may show one above its prompt box for that lane (it keeps the lane's computer at the price with ads). An agent may also suggest a sponsored tool for something you need. Chats that do not use DAEX Cloud, and this website, have no ads. With ads on, DAEX Cloud costs less (see the notice of financial incentive below). DAEX Free Models have their own rule (see below).",
    "In the United States, except California, ads start on: your first DAEX Cloud chat or interactive CLI session (or Settings \u203a DAEX Cloud) tells you they are on, with a button to turn them off. In California and the other countries where DAEX offers ads, DAEX asks first and ads show only after you agree. In the United States, a browser that sends a Global Privacy Control (GPC) signal turns them off (see below).",
    "For an ad in a chat that uses DAEX Cloud, DAEX's server sends Gravity:",
    {
      list: [
        "the last messages of that chat (your latest request and the reply, or during a long reply, the reply so far),",
        "your IP address, and your device type, operating system and version, and the app's user agent,",
        "an ID for your account and a session ID for the chat, both scrambled one way so they do not reveal your DAEX account or chat,",
        "a SHA-256 hash of your account email (never the email itself),",
        "labels for Gravity's reports only, never used to pick ads: your plan (Free, Plus, Pro or Max), which DAEX app the chat is in, and whether it is a DAEX Free Models chat, and",
        "a privacy signal: in the United States, that DAEX gives notice of these ads (in the app or on this page) and you have not turned them off; in the EU, the EEA, the UK and Switzerland, that GDPR applies, so Gravity shows ads there without using any ID.",
      ],
    },
    "A tracked interactive DAEX CLI session on DAEX Cloud, or one that created a Cloud lane, can show a compact sponsored card above the terminal, outside its output. The same ad settings apply. For this card, DAEX sends Gravity generic workspace context and the device, account, session and privacy information described above. DAEX never reads terminal contents to choose ads or sends terminal input or output to ad providers.",
    "In the DAEX app for iPhone and iPad, DAEX first asks with Apple's App Tracking Transparency prompt. The email hash is sent only if you allow tracking there; if you don't, ads still show and DAEX sends everything above except the email hash.",
    "When an agent asks for a tool recommendation, DAEX sends Gravity the need the agent described, the session ID and email hash above (the hash under the same rule), and the IP address, country and device of your latest visit to that computer's chats. This is separate from the compact ad above a terminal.",
    "When an ad shows, your app loads it from Gravity's design and tells Gravity directly that the ad was seen and how much of it was on screen; when you open an ad, the link goes through Gravity first, so Gravity can count the click. Gravity receives your IP address and your app or browser's details with those requests. If you give an ad a thumbs up or a thumbs down, DAEX's server tells Gravity your reaction, with the ad's tracking link, the chat's scrambled session ID, your scrambled ID, and your IP address and app or browser details; a thumbs down also hides that ad for you. An ad request from the DAEX app for iPhone and iPad also names the app (its App Store ID).",
    "DAEX Free Models are models that ads pay for. Where they are available (the United States, Canada, the United Kingdom and Australia), Gravity hosts some of them (GLM and DeepSeek), and the rest (Muse Ember 1.1, MiniMax M3.1 Flash, GPT-6 Luna, Claude Haiku 5.5, and on paid plans Particle-1, GPT-6.1 Terra and GPT-6.2 Sol) run through OpenRouter. They work on any computer, only when you choose one of them for a chat or a new chat starts on one, only while they are on for your account, only when your account meets the access rules described under Your DAEX account, and while you have the chat open in DAEX (a turn already running may continue at a slower pace for up to three hours after you leave the chat, unless you turn DAEX Free Models off). To run a model Gravity hosts, DAEX's server sends Gravity each request of that chat: everything the model needs to answer, which includes your messages, the agent's earlier replies and the output of its tools in that chat, with the chat's scrambled session ID, the hash of your account email, and the IP address of the device you have the chat open on (for the first call of a chat started on DAEX Cloud, the device that started it). DAEX's server sets the session ID, email hash and IP address itself, whatever the app sent, removes settings Gravity does not support, limits the length of the reply, and asks for its token counts. When you choose a model Gravity does not host for you, DAEX's server sends each request of that chat through OpenRouter to the model's maker, named beside the model in the list, or to another host that serves the model for it, and not to Gravity. For a model Gravity hosts, unless you only agreed to an earlier notice that did not name other model providers, DAEX's server may also send a request through OpenRouter to another model provider instead of Gravity, for example when Gravity is busy. Either way OpenRouter and that provider get what the chat sends the model (your messages, the agent's replies, and the files, images and tool output it reads) and a scrambled session ID for the chat, and not your IP address, your email or any detail of your account. DAEX asks OpenRouter to use only providers that do not train on it; a provider may keep it for a short time under its own rules, for example to find abuse. In the DAEX app for iPhone and iPad they need tracking allowed in Apple's prompt, because Gravity needs the email hash. Because the ads pay for the model, a chat that used a DAEX Free Model in the last 24 hours shows ads while DAEX Free Models are on for your account, even with ads turned off. Its ad requests send what the list above names, and the model's name and token counts of the chat's last call. In the United States, a browser that sends a Global Privacy Control signal turns DAEX Free Models off too. Turning DAEX Free Models off stops all of it: on desktop and the web app, with the DAEX Free Models switch in Settings \u203a DAEX Cloud; in the app for iPhone and iPad, with the card on the DAEX Cloud page. Choosing a DAEX Free Model in the model picker turns them on again. DAEX keeps where you have these chats open (IP address, user agent, device and country) for up to a day, and deletes it at once when you turn DAEX Free Models off; and, for each chat, when it was used, how many requests it made, and its last model and token counts, for 7 days; and, for each day, what your use of these models cost; and, until your account is deleted, whether DAEX Free Models are on for you and whether you chose that or they started on (with the hash of your account email, your country and region, whether your browser sent a Global Privacy Control signal, and the time) and, for the limits on these models, counts of your calls and tokens, and what they cost, since your last ad request, and how many ad requests in a row found no ad to show. All of it is deleted with your account, except what your use of these models cost, which stays without your account ID (see Retention).",
    "For the lower price with ads, DAEX keeps, for each DAEX Cloud computer and DAEX Cloud iPhone, when a chat or interactive CLI session on it was last in use (a message sent, a finished reply's ad request, or an ad request during a long reply or for a lane that chat made) or you last started or woke it yourself, which full-price work runs on it (an agent in a plain shell, an automation, or an outside agent) and when that was reported, and when this record last changed. It also keeps a short record of each use, so that one message, reply or start counts once: the chat (for a start, the computer), the message, reply or start, its kind, the computer or iPhone, and the time. It keeps the same short record for a finished reply in a DAEX Free Model chat on your own computer, which changes no price. And it keeps when you answered the first notice about ads. Where ads start on and you have not answered, it keeps when a screen last showed a computer's chats, with only the device type and operating system, so a lane whose own chat is on screen gets no ad in another chat. None of these holds an IP address, a network number, a country or a state. Each use is deleted after two days, and a computer's or iPhone's record two days after it last changed (later only while that computer stays awake with full-price work on record). With ads off, a computer's price no longer follows them, except for a DAEX Free Model chat (above), and they are deleted within two days. A request that comes from a network DAEX Cloud computers use (your own computers', or one a new DAEX Cloud computer joined from) does not count; DAEX notes it in its abuse records, with that network's number and the time. All of it is deleted with your account, except that note, which stays without your account ID (see Retention).",
    "Gravity receives this as an independent controller. Under section 7 of Gravity's Terms it keeps a perpetual license to use what DAEX sends, it may share it with advertisers, and it may not delete it when you ask. For DAEX Free Models, section 7.1 also lets Gravity collect, keep and use everything a chat sends the model, and the model's replies, for any lawful business purpose. This includes what was sent before December 18, 2026. Gravity's own privacy policy is at https://trygravity.com/privacy.",
    "DAEX never sends anything from chats that do not use DAEX Cloud. For an ad, DAEX sends no file contents beyond what is in those messages.",
    "You can turn ads off at any time in Settings \u203a DAEX Cloud, on any plan. After that, nothing is sent and no ads show, except in DAEX Free Model chats while DAEX Free Models are on (above).",
    "Under California and other US state privacy laws, sending this to Gravity for ads can be a \u201csale\u201d or \u201csharing\u201d of personal information. Turning ads off is how you opt out; if you do that in the United States, DAEX won't ask you to turn them back on for 12 months, and turning them back on yourself takes two steps: you choose it, then confirm it. In the United States, a browser that sends a Global Privacy Control signal opts your whole account out: the first time DAEX sees it, ads turn off on all your devices (or stay off, if you never turned them on), and Settings \u203a DAEX Cloud says why. If you then turn them on from that browser, again in two steps, DAEX takes that as your choice and keeps them on.",
    "Notice of financial incentive: with ads on, DAEX Cloud costs less. On the Free plan, Small DAEX Cloud computers use credits with ads off. Where DAEX Cloud shows an ad price (on the Pricing page and beside a computer's price in the apps), a computer uses that lower price while you use a chat or tracked interactive DAEX CLI session on it with ads on (starting or waking it yourself in a DAEX app counts as use), from a country where DAEX offers ads, and for a while after (the Pricing page says how long), and while no full-price work runs on it: an agent you run manually in a plain shell, an automation, or work that an outside agent started through DAEX MCP. At its ad price a Small computer on Free is free; at its full price it uses credits. In apps that do not show an ad price, Small computers on Free are free with ads on only while, in the last 7 days, you turned them on or opened a DAEX Cloud chat from the United States; otherwise, outside the United States included, Small uses credits until you next open one there. The ads pay for that difference, so DAEX's good-faith estimate of the value of the data above is the difference between the full price and the price with ads, as the Pricing page and the apps show it. In California, DAEX asks you first and enters you only after you agree. You can withdraw at any time by turning ads off in Settings \u203a DAEX Cloud, and turn them back on there.",
    "DAEX keeps the IP address, country, state and device of your latest visit to a DAEX Cloud chat (replaced on each visit, and deleted about a day after your last visit, at most 25 hours, or at once when you turn ads off), the ad shown for a reply for about a day, the time you last turned ads on, or opened a DAEX Cloud chat, from the United States, with the network it came from (its internet provider's number, not your address; for free Small computers, and to spot visits sent automatically from a DAEX Cloud computer; kept while ads are on and deleted when you turn them off; when it matches the network DAEX Cloud computers use, DAEX notes that in its abuse records), and daily counts of requests, ads shown and ads hidden for reporting. It keeps none of your messages for this. All of it is deleted with your account, except a note in the abuse records, which stays without your account ID (see Retention).",
  ],
};

const sections: Section[] = [
  {
    id: "summary",
    title: "Summary",
    body: [
      "DAEX runs coding agents on your own computers and on DAEX Cloud computers. The computer running a lane holds its working files and terminals. DAEX also stores a private Git repository for new projects you sync without GitHub. DAEX also sends some data to its own servers and to other companies so that its features work and so that DAEX can find and fix problems. This page lists all of it. These items are on by default:",
      {
        list: [
          "Product analytics, session replay, error reports and automatic diagnostic reports. The apps have no switch for these. On the desktop app, the main way to stop them is the DO_NOT_TRACK=1 setting, described under Your choices. The iPhone app has no way to stop them.",
          "When you are signed in, DAEX copies your GitHub CLI (gh) login to your DAEX account, so that your other computers and DAEX Cloud can use it. It does not ask first.",
          "When you are signed in, DAEX copies the logins of eligible AI coding tools on your computer (for example Droid) to your DAEX account, so that DAEX Cloud computers can use them. Claude Code, Codex and Antigravity sign-ins stay on the computer where you sign in. You can also choose to connect Claude or ChatGPT for all your DAEX Cloud computers. DAEX then stores that sign-in.",
          "Smart decisions sends parts of your chats, the prompt you are typing, and the last lines of idle DAEX terminals to a small AI model run by OpenCode or TypeSafe.",
          "Error reports can include the last lines of DAEX's logs, which can hold file paths and parts of chat text.",
          "Your account server keeps the names of your computers, projects, lanes and branches, and the folder paths of your projects, so that every device you sign in on can show them.",
          "While ads are on in DAEX Cloud (in the United States, except California, they start on), DAEX sends the last messages of chats that use DAEX Cloud, your IP address and device, and scrambled IDs to Gravity, its ad partner, to show ads. See Ads in DAEX Cloud chats and CLI sessions.",
          "DAEX also advertises in other AI apps through Gravity. Unless you turn website analytics off, this website runs Gravity's ad pixel. If you came to DAEX from a Gravity ad, or signed up in the United States or Canada, DAEX tells Gravity when you create your account, when you first run an agent, when you return to run an agent at least 20 hours later, and when you first pay for a plan, with your email (Gravity keeps only a hash of it) and IP address, so Gravity can tell whether one of its ads brought you. See This website and Your DAEX account.",
        ],
      },
      "Product analytics never includes prompts, code, file contents or terminal output. The sections below say exactly what goes where, how long it is kept, and what you can turn off.",
    ],
  },
  {
    id: "account",
    title: "Your DAEX account",
    body: [
      "You need a DAEX account to use DAEX. Clerk runs sign-in for DAEX. When you sign up or sign in, Clerk and DAEX's account server receive your email address, your name and profile picture if your sign-in method gives them (Apple, Google or GitHub), how you signed in, and an account ID. Clerk also records the device and network address of each sign-in for security.",
      "DAEX's account server keeps your plan, your DAEX Cloud credits and usage, and your billing status. Stripe handles payments. DAEX does not see or store your full card number.",
      "If you came to DAEX from a Gravity ad (see This website), or signed up on DAEX's web sign-in page from the United States or Canada (the page asks its own server, once per browser session, only whether your country is one of those two), DAEX's account server keeps a record for your account for 30 days (DAEX on the web keeps an ad click for this only when your country is the United States or Canada): the ad click if there was one, and the IP address and browser (user agent) you signed up from. It tells Gravity's Conversions API when you create your account, when an agent first finishes a turn you started on a computer signed in to your account, when an agent finishes another turn you started at least 20 hours later (the DAEX app tells DAEX's server at most once per launch and once an hour while running, only that it happened and never what the agent did, and not while analytics is off in that app), and when you first start a paid DAEX Cloud plan (with that plan's monthly price). Each report carries your account email (Gravity stores only a SHA-256 hash of it), your sign-up IP address and browser user agent, and an ID for your account scrambled one way; when you came from a Gravity ad, also Gravity's click identifiers, the pixel's visitor and session IDs and the device details it read on this website. Without an ad click, Gravity uses the email and IP address only to check whether it showed you a DAEX ad in the last 7 days, and credits that ad if it did. DAEX never does this while ads are off for your account (turning ads off is your opt-out of this too; see Ads in DAEX Cloud chats and CLI sessions), and never when the browser you signed up in, or came from on daex.dev, had website analytics off or sent a Global Privacy Control signal; without an ad click, never outside the United States and Canada. Gravity uses it to measure and improve DAEX's ads, and receives it as an independent controller under its own privacy policy (https://trygravity.com/privacy). If an agent finishes turns before DAEX's server has recorded your sign-up, the server keeps only the times of the earliest and latest runs, for up to 3 days, so they can be reported once the sign-up is recorded. The kept click and the record of its reports are deleted with your account.",
      "When you create an account, DAEX's account service records one sign-up event in product analytics with how you signed up (for example GitHub, Google or email), where you signed up (desktop, iPhone, web, CLI or the website), and, when you came from DAEX's website, which kind of site sent you there and which website button you used, each from a short fixed list.",
      "About a day after you sign up, DAEX sends one getting-started email through Resend. It greets you by your first name when your account has one. DAEX may also send a few emails about using DAEX: a reminder when you have not used DAEX for a few weeks, a weekly summary of your DAEX Cloud use, and tips after you start. DAEX picks who gets them from your account, its DAEX Cloud computers and chats, and, for a one-time reminder, the last time your account used a DAEX app in product analytics. Every email has an unsubscribe link, which can stop one kind of email or all of them. DAEX also sends emails about your account, your plan and your DAEX Cloud computers. When you share a lane with someone, DAEX emails the invite, with your name, to the address you enter.",
      "You can start on Free with only a DAEX account, without GitHub or a payment card. Connecting a GitHub account at least 30 days old, or saving a payment card (no charge), raises the smaller daily limit on some DAEX Free Models and eases the limits for many Free accounts on one network. When you connect a GitHub account, DAEX checks whether it is at least 30 days old and has not already claimed another free plan (a GitHub account under 30 days old does not take away Free access, and counts as verified once it turns 30 days old; one that already claimed another free plan stays refused). Paid plans do not need this check. DAEX also limits free plans to one per computer. For the computer check, DAEX keeps a scrambled ID made from your operating system's machine ID; the server keeps only a keyed hash of it.",
      "To limit abuse on Free accounts, with or without GitHub or a card, DAEX uses a keyed hash of your IPv4 address or the first half of your IPv6 address. It counts accounts, requests and costs for project storage, cloud computers and DAEX Free Models. DAEX keeps the network counts for about two days, the link to your account for seven days after last use and the spending totals used for this check for about three days. If you delete your account, that link stays for the rest of its seven days, under a one-way hash of your account ID in place of the ID, so that deleting an account and making a new one doesn't reset the limits on that network.",
      "DAEX's account server also keeps a keyed hash of the IP address you signed up from, to find bulk sign-ups. DAEX deletes it about a week after you sign up. If you delete your account before then, this record stays for the rest of that week, under the same one-way hash of your account ID.",
      "If DAEX blocks an account for abuse, the block keeps a keyed hash of the account's email address, so that a new account with the same email stays blocked. It can also keep the keyed hash of the network address described above, which blocks other accounts on that network for seven days. Deleting the account does not lift the block: both hashes stay with it, with no end date, although the network hash blocks nobody after those seven days (see Retention).",
      "You can delete your account in the app (Account \u203a Delete account). Deletion removes what DAEX's servers keep for the account, including the items in the next sections, with the exceptions under Retention. Analytics, error reports and diagnostic reports are not removed with the account; they follow the times under Retention.",
    ],
  },
  {
    id: "sync",
    title: "What your account server keeps so your devices stay in sync",
    body: [
      "DAEX shows the same projects, computers and chats on every device you sign in on. To do that, each signed-in computer sends DAEX's account server:",
      {
        list: [
          "the computer's name, operating system, DAEX version, the network addresses other devices can use to reach it, the path of its DAEX data folder (~/.ade), and a hashed hardware ID;",
          "the GitHub repositories you opened in DAEX in the last 90 days (owner, name and default branch) and the folder path of each one on that computer;",
          "a list of your lanes, with each lane's name, branch name and pull request number;",
          "your account-wide settings.",
        ],
      },
      "These items are stored as readable data on the account server (Cloudflare), because every device must be able to show them. They are not product analytics.",
    ],
  },
  {
    id: "project-storage",
    title: "Where your project files go",
    body: [
      "When you start a synced project without publishing it to GitHub, DAEX stores your Git repository privately in Cloudflare Artifacts through git.ade-app.dev. Your project stays in sync across DAEX Web, Desktop, your phone and DAEX Cloud computers. The repository holds files and Git history. Automatic saves can also include changes you have not committed yet.",
      "The connection is encrypted, and DAEX can read the repository to provide this service. DAEX never uses your stored repository to train AI models. When you ask an agent to work on your code, the AI provider can receive files the agent reads, as described below.",
      "On desktop, you can turn off Publish to GitHub and choose Keep only on this computer. Your source files stay on that computer. The account project list syncs only details such as the project name, folder path and which computer has it. The project list never uploads source files. The same applies when you open a local folder without a remote.",
      "When DAEX finishes switching the project to GitHub, the old private copy becomes read-only. DAEX schedules it for automatic deletion after 30 days. This is the same when you publish from DAEX Desktop, DAEX Web or your phone.",
      "Before it deletes the old copy, DAEX checks that your work is on GitHub. If it can't confirm that, it keeps the copy longer than 30 days and checks again, at least once a week. This happens when the old copy has private saves that are not on GitHub and you have not confirmed that they can go, when your GitHub account is no longer connected to DAEX, when the GitHub repository is missing or can't be reached, or when a branch or tag on GitHub no longer contains what DAEX published. If DAEX locks a project for a safety review, it does not delete the copy while the lock is on.",
      "Deleting an unpublished project from DAEX storage removes it from your list and stops new writes immediately. You have 30 days to restore it before automatic deletion. Deleting your DAEX account starts deletion of all these repositories immediately, without a recovery period. Neither action deletes copies on your own computers or GitHub.",
    ],
  },
  {
    id: "logins",
    title: "Logins, keys and passwords DAEX saves to your account",
    body: [
      "DAEX keeps some logins in your account so that you sign in once and your other computers, the web app and DAEX Cloud computers can use them:",
      {
        list: [
          "GitHub CLI login. When you are signed in to DAEX and to the gh tool on a computer, DAEX reads gh's login token and saves it to your DAEX account automatically, with no question. Your other computers then use it for git and GitHub. A GitHub token you paste into DAEX is saved to your account too. You can take the gh login off your account in Settings \u203a GitHub.",
          "AI tool logins. On each signed-in computer, DAEX checks the login files of these tools about every 30 seconds and saves a changed login to your account. For most tools the saved copy is the whole login file, which can include the refresh token and the email of that tool's account. The tools are: Grok Build, Droid, Kimi, Qwen (its key settings, not a Qwen OAuth sign-in), Devin, OpenCode (only its opencode.ai sign-in, without the refresh token), and Pi (only its xAI sign-in and its saved keys, never its Anthropic login). For GitHub Copilot, DAEX saves the GitHub CLI login only when you turn that on for Copilot. DAEX Cloud computers use these saved logins to run your agents. DAEX does not copy Muse sign-ins. A login that a tool keeps in the system keychain or keyring stays on that computer. You sign in to Claude Code, Codex and Antigravity separately on each of your own computers. DAEX never copies those logins to your account or another computer. It can use them on the computer where you signed in to check your usage limits. You can stop sharing eligible logins with \u201cShare my sign-ins with DAEX Cloud\u201d in Settings \u203a DAEX Cloud, and remove saved logins there.",
          "Claude and ChatGPT for DAEX Cloud, only if you connect them. For Claude, DAEX saves the setup token you paste and the name you give it. For ChatGPT, you approve a separate sign-in with a code. DAEX's account server keeps that sign-in, its email and its refresh token, and renews it with OpenAI. Each DAEX Cloud computer gets the Claude token, or a ChatGPT access token that ends after some days, and never the ChatGPT refresh token. Your own computers never receive these sign-ins. Choose Disconnect in Settings \u203a DAEX Cloud to delete them from DAEX. Deleting your account deletes them too.",
          "Passwords & Secrets, API keys for AI providers, and your Linear sign-in. When you sign in, DAEX moves these into your account's vault. If you save a Gemini API key for Antigravity on DAEX Cloud, DAEX stores it under API keys in that vault. Secrets you saved before this vault existed were moved in without a question.",
        ],
      },
      "How they are protected: the GitHub, ChatGPT and AI tool logins are encrypted on DAEX's server with a key that DAEX's server holds. Passwords & Secrets are encrypted on your computer, and DAEX's key service holds the key that opens them. In both cases a copy of the database alone opens nothing. This is not end-to-end encryption: a person at DAEX with access to the server keys could read them. DAEX does not do this, but it is technically possible.",
    ],
  },
  {
    id: "smart-decisions",
    title: "Smart decisions (Jev)",
    body: [
      "Smart decisions uses a small AI model to decide things such as whether a chat is waiting for you, whether a status line is out of date, which model fits a new prompt, which command you want in the \u2318K palette, and an emoji for a new lane. It is on by default, also before you sign in.",
      "To decide, DAEX sends the model short text from your work:",
      {
        list: [
          "when a chat turn ends: your last message and the agent's reply;",
          "for CLI agents in a DAEX terminal, and for any other idle DAEX terminal unless you turn off \u201cAlso check plain terminals\u201d: up to the last 40 lines on the screen (at most 4,000 characters), with secret-looking values removed;",
          "for the status line: the agent's final reply, your last message (up to 600 characters) and the current status line;",
          "for the model hint: the prompt you are typing, before you send it, the lane name, the number of attached files and images, and one-line summaries of your recent new chats;",
          "for the \u2318K palette: what you typed, the current page and the lane name;",
          "for lane emoji: the lane name.",
        ],
      },
      "This text goes first to OpenCode (opencode.ai) and its free model. If you choose to use your own OpenCode Zen balance, it goes there. When the free daily allowance is used up, DAEX's server forwards the same text to TypeSafe (typesafe.ai) with DAEX's key. DAEX's server does not store or log that text; it records only counts, status and timing. OpenCode and TypeSafe handle it under their own terms.",
      "You can turn Smart decisions off, as a whole or per feature, in Settings \u203a Chat \u203a Smart decisions.",
    ],
  },
  {
    id: "ai-providers",
    title: "AI providers and DAEX Cloud computers",
    body: [
      "When you chat with an agent, your prompts, the code and files the agent reads, and tool output go to the AI provider of the model you picked (for example Anthropic, OpenAI, Google, xAI or OpenCode), under that provider's terms. DAEX does not put this content in product analytics.",
      "If you use OpenCode Zen's free models without your own provider account, your prompts go to OpenCode's Zen service. DAEX Free Models run on Gravity's service or on other model providers'; see Ads in DAEX Cloud chats and CLI sessions.",
      "DAEX Cloud Linux computers run on servers from Agent 37. DAEX Cloud Macs, where available, run on NoMac's service, which also keeps the disk of a Mac while it is stopped. Everything in a cloud lane (its code, chats, terminals and the logins it uses) is on that computer. When a cloud lane rests, DAEX's server keeps its saved chats, terminal copies, git summaries, queued messages and lane backups. A lane backup holds the lane's work that isn't on GitHub, and small files that git ignores, such as an ignored .env. These are encrypted with a key for your account that DAEX's server holds. This is encryption at rest, not end-to-end encryption.",
      "DAEX watches each cloud computer's CPU use and activity to find mining and other abuse, and to put idle computers to sleep.",
      "DAEX Cloud iPhones, where available, run on NoMac's service. On every plan, when a build or feature needs a simulator capability NoMac does not offer, they run on Revyl's service. On a paid plan, they also run there when NoMac has no iPhone free.",
      "Cloud iOS builds run on Revyl's macOS build runners on both Free and paid plans. On your first Revyl build or iPhone session, DAEX creates a Revyl workspace for your account under an ID derived from your account ID and a placeholder address at ade-app.dev, so your email address never reaches Revyl. For both cloud install links and cloud TestFlight builds, DAEX uploads your app's source code to that workspace and keeps dependency caches (packages and pods, not built apps) between builds. For a cloud install link, Revyl hosts the finished unsigned .ipa file for download. For a cloud TestFlight build, Revyl keeps the finished signed .ipa file too, and DAEX sends a temporary copy of your App Store Connect API key (key ID, issuer ID and private key) as a build secret so Xcode on the runner can sign the app and upload it directly to App Store Connect; DAEX deletes the key from Revyl once the build ends: usually at once, otherwise in a check that runs about every ten minutes, and it tries again if a deletion fails. If the build cannot start, DAEX deletes the key right away. When you delete your DAEX account, DAEX disconnects your Revyl workspace.",
    ],
  },
  {
    id: "relay",
    title: "The connection relay",
    body: [
      "Your phone, the web app and your other computers reach a computer directly when they can, and through DAEX's relay on Cloudflare when they cannot. The relay is not end-to-end encrypted: the connection is encrypted up to the relay, and the relay can read the pairing secrets and the sync traffic that go through it, which includes chats, files and terminal output that you open on another device. End-to-end encryption for the relay is planned work and is not available yet.",
    ],
  },
  {
    id: "texting",
    title: "Texting a scout",
    body: [
      "Where it is offered, you can text one of your scouts from the Messages app. It is off until you enter your phone number and send the first text yourself. Photon provides the scout's number. Photon and Apple's iMessage carry the texts, so Photon gets your phone number, the scout's name and picture, and everything you and the scout text each other, including pictures and files. Don't text passwords or keys; the scout sends you to DAEX for those.",
      "DAEX's account server keeps your number encrypted, the scout's number and when you last texted. It passes each text to the computer your scout runs on and does not keep it; your scout's chat does. DAEX never sells your number or uses it for marketing, and only your scout texts it. DAEX deletes the number when you turn texting off, reply STOP, go 15 days without a text (after two warning emails), or delete your account.",
    ],
  },
  {
    id: "analytics",
    title: "Product analytics (PostHog)",
    body: [
      "DAEX's desktop app, its background service, DAEX on the web and the iPhone app send product analytics to PostHog. It is on by default and the apps have no switch for it. DAEX removed the in-app switch in October 2026 (see Changes). The desktop app and the web app still honor an opt-out you recorded in an earlier version. The iPhone app does not. DO_NOT_TRACK=1 stops it on the desktop app and its background service (see Your choices). This website has its own switch, described below.",
      "Events help DAEX understand sign-ups, which features people use, reliability and quota health. App analytics never includes prompts, source code, file or terminal content, repository names, file paths, URLs, query strings, referrers, branch names, or session titles. DAEX does not use automatic click or page capture. The apps and this website ask PostHog whether this session may be recorded so that DAEX's own team is never recorded.",
      "With product analytics on, DAEX may offer an optional survey on desktop or the web. DAEX uses a scrambled account ID to check eligibility with PostHog. Your account keeps launch counts, active days and survey history so you do not get the same survey on both devices. DAEX tells PostHog when you see, dismiss or answer a survey, along with the answers you choose to submit. Before typed text goes to PostHog, DAEX removes secrets, email addresses and absolute file paths and cuts it at 2,000 characters. DAEX's account server also checks the answer (and, on desktop, whether it earns free DAEX Cloud credits) and does not store the text. If that check for free credits can't finish, the desktop app keeps your answer on your computer for up to seven days to try again. Please leave private details out of your answers.",
      "Identity: desktop events carry a random installation ID and a device ID (see Device identifiers). If you sign in, DAEX links that history to a one-way hash of your account ID, and records on that analytics profile your DAEX account ID, plan, platform, app version, and whether the install belongs to the DAEX team. DAEX does not send your email, name or access token to analytics. Signing out starts a new random installation ID, but the device ID stays the same, so events before and after can still be linked to the same computer.",
      "AI usage: for each agent turn, DAEX records the AI provider, the model (only for models in DAEX's built-in catalog; local and custom models are reported as \"other\"), token counts, estimated cost, how long the turn took, and whether it failed. It never records prompts, responses, tool calls, or system prompts.",
      "Errors: when an app reports an error to Sentry (below), the same error also goes to PostHog with less detail: the error type, its message with credentials, email addresses and file paths removed, and the file names, function names and line numbers of its stack trace.",
      "Session replay: DAEX records session replays of the desktop app and the iPhone app: the layout and your taps and clicks. In the desktop app, DAEX's own interface text and error messages (menus, tabs, settings labels, notices) are visible, with file paths, email addresses and secrets removed; your content stays masked: code, chats, terminals, files, the names of your projects, lanes and branches, and anything you type are replaced by asterisks. In the iPhone app every piece of text, typed value and label is masked. Images, terminals, code editors and embedded pages are not recorded, and no console output or network traffic is sent. Replays are kept for one month.",
      "PostHog is set to not store IP addresses and to not look up your location. Event collection is deduplicated and capped on your device before it is sent, so a loop cannot send an unbounded stream of events.",
    ],
  },
  {
    id: "errors",
    title: "Error reports (Sentry)",
    body: [
      "DAEX's desktop app, background service, web app, servers and iPhone app send error and crash reports to Sentry (United States region). They are on by default and the apps have no switch for them. DO_NOT_TRACK=1 stops them on the desktop app and its background service (see Your choices). The iPhone app does not honor an opt-out stored by an earlier version.",
      "A report can include the error message and stack trace, file paths, the DAEX version and build, operating system and hardware details, locale and time zone, the DAEX action or screen involved, DAEX IDs such as lane and chat session IDs, your device ID and the hash of your account ID, and, for native crashes, a memory snapshot of the crashed process. On the iPhone, a short, fully masked screen recording can come with an error.",
      "Reports from the desktop app and its background service can also attach files: the last 1,000 lines of DAEX's log and of the background service's log, recent service logs, and, for an error in the project list, DAEX's list of projects with their folder paths. DAEX removes credentials, API keys, tokens and secret-looking values from these files. It does not remove anything else: log lines can contain file paths, the arguments of DAEX actions and, where a log line has it, parts of chat text. A memory snapshot can, rarely, contain fragments of any data the process held at the time.",
      "DAEX's account server also sends Sentry its log lines, cut down to the name of what happened, counts, yes/no values and fixed codes such as a plan or a status. They have no account ID, email address, repository name or error text.",
      "Sentry may derive an approximate location from the network address of a report; DAEX configures Sentry not to store the address itself. Reports are kept for 30 days.",
    ],
  },
  {
    id: "diagnostics",
    title: "Diagnostic reports",
    body: [
      "When the desktop app or its background service sees certain failures, it sends an automatic diagnostic report to DAEX's server, at most three a day from each computer. It does not ask first; a notice tells you after it was sent. You can also send a report yourself with \u201cReport this error to DAEX\u201d or Settings \u203a Send a report; then you see the full text before it is sent.",
      "A report is text: what DAEX was doing, app and background-service state, recent log lines, the computer's model, memory and running DAEX processes, your device ID and a short hash of your account ID. DAEX removes credentials and secret-looking values first. Reports are kept in DAEX's storage on Cloudflare for up to 30 days. DO_NOT_TRACK=1 stops automatic reports; a report you send yourself is always sent.",
    ],
  },
  {
    id: "usage-report",
    title: "Daily usage report",
    body: [
      "Once a day, each desktop install sends DAEX's server a usage report for routing research: the AI provider and model IDs you used, token sums, list-price and billed costs, your plan tier with each provider, quota readings, the local hour of each turn, your time-zone offset, the app version and platform. It never holds an email, account ID, path, lane, chat, prompt or computer name. Its install ID comes from a random value that never leaves your computer, so it cannot be linked to product analytics. Reports are kept for 180 days. It stops with product analytics (DO_NOT_TRACK=1), and ADE_USAGE_RESEARCH=0 stops only this report.",
    ],
  },
  {
    id: "device-ids",
    title: "Device identifiers",
    body: [
      "The desktop app computes a device ID: a SHA-256 hash of your operating system's machine ID (IOPlatformUUID on macOS, MachineGuid on Windows, /etc/machine-id on Linux) and the path of the DAEX data folder (~/.ade), cut to 16 characters. It stays the same when you reinstall DAEX or sign out. It is on product analytics events, error reports, diagnostic reports, and the machine record on your account server (as a separate hash). The raw machine ID never leaves your computer.",
      "The iPhone app's device ID is a hash of Apple's identifier for vendor, which changes if you remove every DAEX app from the device. The iPhone app also registers a push notification token with DAEX's push service so that it can tell you when an agent needs you.",
    ],
  },
  {
    id: "desktop-extras",
    title: "Other things the desktop app sends",
    body: [
      {
        list: [
          "Weather on the Home page: when the weather widget is shown, DAEX asks ipinfo.io for the city of your network address (unless you pick a place yourself) and asks Open-Meteo for the forecast of that place.",
          "Integrations you connect, such as GitHub, Linear, Jira and Apple Music, exchange data with those services as the feature needs. DAEX's webhook service receives GitHub events for repositories where you install the DAEX GitHub App, and holds them so your computers can pick them up.",
          "Model lists and app updates: DAEX checks for new versions on GitHub and reads model lists from provider and catalog services.",
        ],
      },
    ],
  },
  {
    id: "ios",
    title: "The iPhone app",
    body: [
      "The iPhone app (bundle ID com.ade.ios) uses:",
      {
        list: [
          "Your DAEX account (above), to sign in and to show your computers and projects.",
          "Camera access, only on the device, to scan a pairing QR code. Frames are not stored or sent.",
          "Local network discovery (Bonjour, _ade-sync._tcp) to find your own DAEX computer on the same network.",
          "The microphone and speech recognition, only on the device, to dictate prompts. Audio is not uploaded.",
          "Face ID, only on the device, before it shows or copies a saved password.",
          "Push notifications, through DAEX's push service and Apple.",
          "A local database and caches of the projects, files, chats and screens you open, so screens load fast and work offline.",
        ],
      },
      "What you type or attach in a chat goes to the computer that runs the chat, directly or through the relay. For a DAEX Cloud chat, that computer is on DAEX Cloud, and DAEX's server keeps saved chats as described above.",
      "Product analytics, masked session replay and error reports are on by default in the iPhone app. It has no in-app switch, and it ignores an opt-out stored by an earlier version. Analytics never includes source code, files, prompts, pairing data or computer addresses.",
    ],
  },
  {
    id: "website",
    title: "This website",
    body: [
      "Unless you turn website analytics off on this page, the site records a daily visit signal, an allowlisted page category, allowlisted button and feature-demo clicks, which home page sections you stop at, how long you are active on a page, how far you scroll, which tabs of the live demo you use and how many times you click in it, where a link you click goes (as a category such as \u201cdocs\u201d, never the address), each step you take in the prompt box (typing started, the model, computer and way to sign in you choose, and the length of your prompt as a range, never its words), which of two versions of these pages you were shown, coarse browser error categories, and a daily event-budget summary. To understand where visitors come from, each event also carries the page address you are on, the site that linked you here, and any campaign tags (utm_source, utm_medium, utm_campaign, utm_term, utm_content) in the link you followed, plus the first such source this browser arrived from. Each event also carries your browser's user-agent string (browser name and version, and operating system) so that crawlers can be told apart from people. Page addresses keep only the path and campaign tags; other query parameters and fragments are removed, and only the linking site's address without its query is kept. It never sends an error message or stack trace.",
      "With website analytics on, the site also records session replays and heatmaps: the page layout, its public text, and where you click and how far you scroll. Anything you type is masked, all text on the /open and /pair link pages is masked, embedded demos and videos are not recorded in replays, and the /open and /pair pages get no heatmap. Website analytics is on by default; before October 29, 2026 the site asked first.",
      "The site uses a random browser ID in local storage for retention analysis, and keeps the visit's arrival source in session storage and the first arrival source in local storage. Nothing is sent until the page sees a mouse move, touch, key press or scroll, so automated link checkers are not counted; a flag in local storage remembers that this browser passed. Its own analytics events are capped at 143 per UTC day. Requests to PostHog omit credentials, disable person profiles and location lookup, and use no analytics cookies. Like any HTTPS service, PostHog and Cloudflare, which hosts this site, still receive network details needed to answer the request.",
      "What you type in the prompt box, and the model and computer you choose there, stay in this browser's storage so they are not lost, also with website analytics off. They are used for 7 days; after that, the next page with the box that you open removes them. They leave the browser only when you choose how to sign in (or, if this browser is already signed in to DAEX on the web, when you press Build it here): the site then opens DAEX on the web and passes them in the part of the address after the #, which browsers do not send to servers. The site then clears its copy, except one in the same tab so that the Back button brings your words back.",
      "When you arrive from a link with a promo code (for example ?code=SHIPIOS), the site keeps that code in local storage, also with website analytics off, and uses it for 30 days. After that, the next page of this site you open removes it; the sign-in page the desktop app opens only ignores it. It is kept so that it can be added when you create your account: links to the web app and the desktop app's sign-in page carry it. The site, and the sign-in screens of the DAEX apps when you enter a code there, ask DAEX's account server what the code gives. DAEX's account server keeps the code you used with your account, and product analytics records when a promo code is accepted, refused or paid, without your email. Clearing site data removes the kept code.",
      "Even with analytics off, your browser may contact GitHub for the repository star count and Product Hunt for its badge. Both services receive network details such as your IP address when your browser requests these items. The site asks your browser to omit the referring page and saves the star count for this tab\u2019s session when storage is available.",
      "With website analytics on, and unless your browser sends a Global Privacy Control signal, this site loads the X (Twitter) advertising pixel to report visits and clicks on download buttons. You can turn off website analytics on this page. The web app can also report a new account to X when its analytics settings allow it. Your browser sends these requests directly to X and may include cookies where your browser allows them.",
      "Advertising measurement: DAEX advertises in other AI apps through Gravity (IRIS Inc.). Unless you turn website analytics off on this page, your browser sends a Global Privacy Control signal, or you are in the EU, the EEA, the UK or Switzerland (the site asks its own server, once per browser session, only whether your country is one of these, from your IP address; when it can't tell, it counts as one), the site loads Gravity's pixel, which reaches Gravity through this site's own address (/gr/). It records the pages you view, how you use them (clicks, including on the download buttons, how far you scroll and how long a page stays in view) and, when you arrived from a Gravity ad, that ad click, using Gravity's cookies and local storage (a visitor ID kept for up to 180 days, the ad click for up to 30 days, and a session ID); Gravity receives your IP address and browser details with those requests, and the pixel adds a fingerprint of your browser (from how it draws a hidden test image, and its graphics details) so Gravity can recognise the same browser again, also after its cookies are cleared. The site turns off the pixel's options to read what you type into forms, to copy other ad tags and analytics data on the page, and to read your browser's Topics interests. It does not load on the /open, /pair, /invite and /device link pages. When you arrived from a Gravity ad, the site also keeps that ad click (Gravity's click identifiers, with the pixel's visitor and session IDs and the device details it reads: time zone, screen and window size, operating system and connection type) in this browser's local storage for 30 days, and adds it to links into DAEX on the web and to the sign-in page that the desktop app and the CLI open (they pass through daex.dev/continue for this), so that a sign-up can be credited to that ad (see Your DAEX account). Turning website analytics off deletes the kept click and stops the pixel at once, also on pages already open: the site sets a cookie (daex_gr_off) that tells /gr/ to pass nothing more on to Gravity, and turning website analytics back on removes it. So that DAEX's own ads do not reach people who already use DAEX, DAEX may give Gravity a list of SHA-256 hashes of its users' account emails, which Gravity matches with its own users only to leave them out of DAEX's ads; accounts with ads turned off, or whose browser sent Global Privacy Control, are not on it. An earlier advertising pixel, Freebuff's, ran from October 20 to November 17, 2026 (see Changes).",
    ],
  },
  {
    id: "processors",
    title: "Companies that receive data",
    body: [
      "Each company below receives only the data the sections above describe for it.",
      {
        list: [
          "Clerk \u2014 sign-in and account profiles.",
          "Stripe \u2014 payments and billing.",
          "Resend \u2014 DAEX's emails.",
          "Photon \u2014 texts between you and a scout, when you turn on texting.",
          "Cloudflare \u2014 this website, DAEX's servers, databases and storage (including Git repositories in Cloudflare Artifacts), the connection relay, the vault and key service, and diagnostic reports.",
          "Product Hunt \u2014 the featured badge on this website.",
          "X (Twitter) \u2014 ad conversion measurement for website visits, download clicks and web sign-ups.",
          "PostHog \u2014 product analytics, session replay, a copy of error reports, and the operational logs of DAEX's servers, in the United States.",
          "Sentry \u2014 error and crash reports, in the United States.",
          "OpenCode \u2014 Smart decisions and OpenCode Zen's free models.",
          "TypeSafe \u2014 Smart decisions, when the free allowance is used up.",
          "Agent 37 \u2014 the servers that run DAEX Cloud Linux computers.",
          "NoMac \u2014 DAEX Cloud Macs and DAEX Cloud iPhones, where available.",
          "Revyl \u2014 cloud iOS builds (install links and TestFlight builds) on Free and paid plans, and DAEX Cloud iPhones when NoMac lacks a needed capability (every plan) or has none free (paid plans).",
          "Apple \u2014 push notifications, Sign in with Apple, and Apple Music when you connect it.",
          "Google and GitHub \u2014 sign-in, when you use them to sign in. GitHub also provides the website\u2019s star count, hosts DAEX's releases and receives the git and GitHub requests your agents make.",
          "AI providers you use \u2014 your prompts and the content your agents send, under each provider's terms.",
          "ipinfo.io and Open-Meteo \u2014 the weather widget.",
          "Mintlify \u2014 serves the documentation at /docs.",
          "Gravity (IRIS Inc.) \u2014 DAEX\u2019s ad partner for ads in chats and CLI sessions that use DAEX Cloud, and the host of DAEX Free Models; see Ads in DAEX Cloud chats and CLI sessions below. Also the ad network DAEX advertises on, with its pixel on this website; see This website and Your DAEX account.",
          "OpenRouter \u2014 a routing service for model providers, used for some DAEX Free Models requests; see Ads in DAEX Cloud chats and CLI sessions below.",
        ],
      },
      "DAEX requires PostHog and any other analytics processor to act only for DAEX's analytics and not to use DAEX analytics for advertising or their own profiling. DAEX does not send PostHog analytics to advertisers. The separate reports to X are described in \u201cThis website\u201d above. See \u201cAds in DAEX Cloud chats and CLI sessions\u201d below for what Gravity receives while ads are on, and This website and Your DAEX account for Gravity's advertising measurement of people who came to DAEX from a Gravity ad.",
    ],
  },
  sponsoredSection,
  {
    id: "not-collected",
    title: "What DAEX does not collect",
    body: [
      {
        list: [
          "Product analytics never includes prompts, model replies, code, diffs, file contents or terminal output, and no email addresses, names or IP addresses.",
          "DAEX never copies the Claude Code, Codex or Antigravity login on your computer to your account or another computer. Usage checks run on the computer where you signed in. Connecting Claude or ChatGPT for DAEX Cloud is a separate sign-in that you start yourself.",
          "Raw hardware IDs never leave your computer; only hashes do.",
          "Session replay never records terminals, code editors, images, embedded pages, console output or network traffic, and masks your content.",
          "Dictation, camera pairing and Face ID on the iPhone stay on the device.",
          "The operational logs that DAEX's servers send to PostHog hold no URLs, request bodies, tokens, emails, account IDs or IP addresses. Cloudflare's own logs of DAEX's servers, which DAEX uses to fix problems, can hold account IDs, computer IDs and error text.",
          "Development builds, tests and CI runs send no analytics and no error reports.",
        ],
      },
      "Because of the items above in Logins, Smart decisions, Error reports and Ads in DAEX Cloud chats and CLI sessions, DAEX does not claim that nothing leaves your computer.",
    ],
  },
  {
    id: "retention",
    title: "Retention",
    body: [
      "PostHog analytics events are kept for no longer than one year, and session replays for one month. Sentry error reports are kept for 30 days. Diagnostic reports are kept for up to 30 days. Daily usage reports are kept for 180 days.",
      "What your account server keeps (sync data, saved logins, DAEX Cloud data) is kept while your account exists. The deletion periods for private Git repositories are under Where your project files go. Most account data is deleted with the account; the next three paragraphs list what stays. A saved login you remove, or a computer or lane you delete, is removed from the account sooner. When you delete a DAEX Cloud lane, DAEX keeps its work that isn't on GitHub for 30 days, so that you can restore it. The small files that git ignores, such as an ignored .env, are part of it and stay encrypted for the same 30 days. You can remove all of it at once in Settings, under Recently deleted.",
      "Some records stay after you delete your account, so that a new account cannot get the free plan, free credits or referral rewards again, and so that blocks and abuse reports still hold. DAEX keeps them under a one-way hash of your account ID in place of the ID, with no end date. They are: the free-plan claim with the hash of your computer; the GitHub claim with your GitHub user ID; the free unlock of a payment card, by the card's fingerprint; blocks (with a keyed hash of the blocked account's email address and, if DAEX blocked its network too, of its network address), abuse events and alerts to the DAEX owner; referral records and earned credits; free credits you got for a survey, with the hash of your computer; a promo code that gave you credits, with the hashes of the computers your account was seen on; the DAEX Cloud iPhone sessions and daily cloud iOS build cost totals, for the cost report; what your use of DAEX Free Models cost each day, for the cost report and DAEX's daily spending limit (the number of requests, and a request whose cost never came, go after about 35 days); and the records of your DAEX Cloud computers (size and dates, without their names) with their daily usage and cost, for the cost report and for usage the computer provider reports late.",
      "Two records that limit abuse stay under the same hash for a short time only: the link to each network you used a Free account on (a keyed hash of its address), until seven days after your last use there; and the keyed hash of the IP address you signed up from, until about a week after you signed up.",
      "The account record stays under your account ID, marked as deleted, with your plan, credits used and payment customer ID, so that DAEX can still delete a computer that a sign-in still in progress creates. Everything else is deleted with the account, on DAEX's account server and on its relays. This includes the list of computers you signed in to DAEX on (names, network addresses, folder paths, hardware hashes and device keys), the computers' power and delete logs, your phones and their push tokens, your alerts, your repository and Linear links and custom webhooks, and your lane shares (a share you gave or received closes at once and is deleted about 15 minutes later). A few records that belong to other people or to a shared service stay without your account ID: an invite that another person sent to your email address stays in their records (it expires after 24 hours, and the record goes after 90 days); a repository or Linear workspace stays linked to nobody, so that another account can link it again; a Linear agent install and its sessions keep the Linear user IDs that Linear sends; and a device sign-in that is still in progress goes when it expires, within about an hour. Ask by email if you want any of the kept records removed.",
      "A computer that is still signed in can send data for a short time after you delete your account, because its sign-in stays valid until it expires. So DAEX runs the deletion again 15 minutes, 75 minutes, 3 hours and 24 hours after it, and keeps your account ID on a list of deleted accounts until the last run. The webhook relay keeps the ID about one day more, to record when it deleted its own copies. If a run fails, DAEX tries it again for up to a week, and the DAEX owner gets an alert when it still fails.",
      "Desktop analytics state (its installation ID, signed-in identity hash, milestones, hashing salt, preference and quota counters) is stored in the secrets directory of the DAEX data folder (~/.ade) until you delete it. You can keep, move or delete the copies on your disk.",
      "Unpairing the iPhone app clears its saved computer and pairing credentials, but synced data, caches, the analytics ID and quota counters can stay in the app until you remove the app's data. iOS Keychain items can survive an uninstall on some systems, so unpair before you uninstall if you want to clear pairing credentials.",
      "This website stores a browser ID, event-budget counters, the first source this browser arrived from, which version of the home page it was given, the prompt box\u2019s unsent draft, and your analytics preference. Turning analytics off creates a new browser ID and forgets the first source, but keeps the preference and counters; clearing site data removes them.",
      `To ask what DAEX holds about your installation or account, or to ask for earlier deletion, email ${CONTACT_EMAIL}. DAEX may need details from your installation or account to find the records. Data sent to AI providers and other companies follows their own retention rules.`,
    ],
  },
  {
    id: "choices",
    title: "Your choices",
    body: [
      {
        list: [
          "Turn off Smart decisions, or single Smart decisions features, in Settings \u203a Chat \u203a Smart decisions.",
          "Stop sharing AI tool logins with DAEX Cloud with \u201cShare my sign-ins with DAEX Cloud\u201d in Settings \u203a DAEX Cloud, and remove saved logins there.",
          "Take your GitHub CLI login off your account in Settings \u203a GitHub.",
          "Turn off ads in DAEX Cloud in Settings \u203a DAEX Cloud (in the United States, this opts you out of the \u201csale\u201d or \u201csharing\u201d of the data they use).",
          "Remove the weather widget from the Home page, or pick a place yourself.",
          "Set DO_NOT_TRACK=1 in the environment DAEX runs in to stop product analytics, error reports, automatic diagnostic reports and the daily usage report from the desktop app and its background service. The background service takes DO_NOT_TRACK from the app that installed it, so a service installed before you set it can keep sending until DAEX installs the service again. ADE_SENTRY_DISABLED=1 (error reports only) and ADE_USAGE_RESEARCH=0 (the daily usage report only) work for the app you start with them, and do not reach the background service. The iPhone app and the web app have no equivalent setting today.",
          "Revoke camera, microphone or local network access in iOS Settings \u203a DAEX.",
          "Delete your DAEX account in Account \u203a Delete account.",
          "Turn website analytics off with the control below. You can also call window.adeAnalytics.setEnabled(false) from the browser console.",
        ],
      },
      "DO_NOT_TRACK does not stop the features in Logins, Smart decisions or sync, because they are part of how DAEX works; use their own controls above.",
    ],
    analyticsControl: true,
  },
  {
    id: "children",
    title: "Children",
    body: [
      "DAEX is a developer tool and is not directed at children under 13. DAEX does not knowingly collect personal information from children.",
    ],
  },
  {
    id: "changes",
    title: "Changes to this policy",
    body: [
      "When DAEX makes a material change, it updates this page and the date at the top, adds an entry below, and shows a one-time notice in the desktop app, DAEX on the web and the iPhone app. If you keep using DAEX after a change, you accept the changed policy.",
      {
        list: [
          `January 3, 2027 \u2014 You can now connect your Claude or ChatGPT subscription once for all your DAEX Cloud computers. If you do, DAEX stores that sign-in and gives it to your DAEX Cloud computers only. The logins on your own computers are still never copied.`,
          `January 2, 2027 \u2014 Prompt box on this website: described the box on the home and product pages, what this browser keeps of it (your words, model and computer, used for 7 days), how it is passed to DAEX on the web, and the steps website analytics records (never your words). Website analytics also records which of two versions of those pages you were shown. The daily cap on its events went from 111 to 143. A browser that sends Global Privacy Control no longer loads the X advertising pixel on this website.`,
          `January 1, 2027 \u2014 Website analytics: this site now also records which home page sections you stop at, how long you are active on a page, how far you scroll, your use of the live demo (tabs and number of clicks, never what you type), and the kind of place a clicked link goes to. The daily cap on its events went from 40 to 111.`,
          `December 29, 2026 \u2014 Your Antigravity sign-in now stays on each computer. Older versions of DAEX could automatically copy a login stored in a file to your account. Copying a login from the system keyring required you to press Allow. Update DAEX to stop sharing these logins. You can save a separate Gemini API key in your account for DAEX Cloud.`,
          `December 28, 2026 \u2014 DAEX Cloud iPhones on Free: explained that a Free account's Cloud iPhone and its app builds now also run on Revyl's service when they need something NoMac does not offer, as on paid plans.`,
          `December 28, 2026 \u2014 DAEX Free Models now start on in the United States outside California, without asking first: the first time you send a message on one, DAEX starts sending that chat to Gravity or the model's provider, and ads show in it. You can turn them off at any time in Settings \u203a DAEX Cloud. In California, Canada, the United Kingdom and Australia, or with a browser that sends Global Privacy Control, DAEX asks you first. An answer you already gave stays as it is.`,
          `December 28, 2026 \u2014 Updated AI tool logins to reflect that DAEX never copies Codex logins (alongside Claude Code) or retired provider proxy logins to your account or DAEX Cloud, and updated remaining "hours" wording to "credits".`,
          "December 28, 2026 — Interactive DAEX Cloud CLI sessions can qualify for ad pricing. DAEX records session and turn identifiers to verify activity. Ads appear above the terminal and ad providers receive no terminal content.",
          `December 28, 2026 \u2014 Gravity ad measurement: for accounts that arrived from a Gravity ad or signed up in the United States or Canada, DAEX now also tells Gravity once when an account returns to finish a person-started agent turn at least 20 hours after its first agent run, with the same identifiers and opt-out rules as the existing sign-up and first-run reports.`,
          `December 26, 2026 \u2014 DAEX Free Models routing and background continuation: updated where Gravity hosts GLM and DeepSeek (now the United States, Canada, the United Kingdom and Australia), listed the additional OpenRouter models (Muse Ember 1.1, MiniMax M3.1 Flash, GPT-6 Luna, Claude Haiku 5.5, and Particle-1 on paid plans), and explained that a turn already running on a DAEX Free Model may continue at a slower pace for up to three hours after you leave the chat unless you turn DAEX Free Models off.`,
          `December 26, 2026 \u2014 DAEX Cloud lanes: when you delete one, DAEX now keeps its work that isn't on GitHub for 30 days, so that you can restore it. A lane backup now also holds small files that git ignores, such as an ignored .env, and those are kept for the same 30 days. DAEX no longer stores the names of those files in its list of your cloud computers, only how many there are.`,
          `December 26, 2026 \u2014 Cloud iOS builds and Free accounts: explained that Revyl runs cloud iOS builds (install links and TestFlight builds) on both Free and paid plans, what Revyl receives (a workspace under a placeholder address without your email, your app's source code and dependency caches, the finished app file, and for TestFlight builds a temporary copy of your App Store Connect key that DAEX deletes once the build ends), and that daily cloud iOS build cost totals stay for the cost report under a one-way hash of your account ID after deletion. Updated Your DAEX account to state that Free starts without GitHub or a card, and that connecting a GitHub account at least 30 days old or saving a card raises smaller limits.`,
          `December 25, 2026 \u2014 Deleting your account: some keyed hashes that DAEX uses to limit abuse now stay after you delete your account, so that deleting an account and making a new one does not lift a block or reset the limits on a network. The hash of each network you used a Free account on stays until seven days after your last use there; the hash of the IP address you signed up from, until about a week after you signed up; and a blocked network's hash, with its block, with no end date. Before, DAEX deleted them with the account. They stay without your account ID, under a one-way hash of it. Corrected in the list of what stays: free hours you got for a survey, and the note in DAEX's abuse records when a request came from a network that DAEX Cloud computers use.`,
          `December 25, 2026 \u2014 Limits on free use: the network check that finds many Free accounts on one network now covers every Free account, with or without GitHub or a card. For the limits on DAEX Free Models, DAEX also counts what your calls cost since your last ad request and how many ad requests in a row found no ad to show. What your use of these models cost now stays after you delete your account, under a one-way hash of your account ID. Corrected where DAEX Free Models are available: the United Kingdom and Australia too, where every one runs through OpenRouter and none through Gravity.`,
          `December 22, 2026 \u2014 Texting a scout: if you turn it on, your phone number and your texts with that scout go through Photon and Apple's iMessage. DAEX's server keeps your number encrypted until you turn texting off.`,
          `December 22, 2026 \u2014 Private Git storage: explained that the 30-day period after you publish to GitHub is the same on Desktop, the web and your phone, and when DAEX keeps the old copy longer to protect your work. Blocked accounts: a block keeps a hash of the account's email address after the account is deleted, and the hash of the network address is cleared. Surveys: explained that submitted survey answers (including typed text, scrubbed for secrets, email addresses and absolute paths and cut at 2,000 characters) are sent to PostHog on desktop and the web, and are not stored on DAEX's account server.`,
          `December 21, 2026 - Explained private Git storage for unpublished projects, local-only folders, deletion and the move to GitHub. Added Free plan network checks and optional surveys on desktop and the web.`,
          `December 18, 2026 \u2014 Gravity's pixel on this website: it now also reports clicks on the download buttons, and the site turns off its options to read what you type into forms, to copy other ad tags and analytics data, and to read your browser's Topics interests. Also described the browser fingerprint the pixel sends to recognise the same browser again.`,
          `December 18, 2026 \u2014 Ads in DAEX Cloud chats: you can give an ad a thumbs up or a thumbs down. DAEX's server tells Gravity your reaction, with the ad's own tracking link, the chat's scrambled session ID, your scrambled ID, and your IP address and app or browser details; a thumbs down also hides that ad. Nothing is sent while ads are off. Ad requests from the DAEX app for iPhone and iPad now also name the app (its App Store ID), so Gravity can send ads the app can draw.`,
          `December 17, 2026 \u2014 DAEX advertises in other AI apps through Gravity. Unless website analytics is off, your browser sends Global Privacy Control, or you are in the EU, the EEA, the UK or Switzerland, this website runs Gravity's ad pixel and keeps the Gravity ad click you arrived with for 30 days, and the desktop app and CLI sign-in page passes through daex.dev to carry it. For accounts that came from a Gravity ad, or signed up in the United States or Canada, DAEX tells Gravity when the account is created, when it first runs an agent and when it first starts a paid plan, with the account email (hashed by Gravity), the sign-up IP address and browser, and any Gravity click identifiers, so Gravity can credit an ad it showed. Turning ads off, website analytics off or Global Privacy Control stops it. So DAEX's ads skip people who already use DAEX, DAEX may give Gravity hashed account emails (never for accounts with ads off or Global Privacy Control). Ad requests in DAEX Cloud chats now also carry your plan, the app and the kind of chat, for Gravity's reports only, and a privacy signal (US: told about ads, not turned off; EU, EEA, UK and Switzerland: GDPR applies).`,
          `December 17, 2026 \u2014 Promo codes: described how this website keeps a promo code from a link, how a code is added when you create your account, that product analytics records when a code is accepted, refused or paid, and which records stay after you delete your account: a promo code that gave you credits, and hashes of the computers your account was seen on.`,
          `December 16, 2026 \u2014 DAEX Free Models: some models now run without Gravity. Choosing GPT-6.1 Terra or GPT-6.2 Sol sends that chat, through OpenRouter, to the model's maker, OpenAI, or another host that serves the model for it, whenever you first turned DAEX Free Models on. A GLM or DeepSeek chat may still go to another provider only after you agree to the updated notice. The provider gets what the chat sends the model and a scrambled session ID, and not your IP address, your email or any detail of your account. DAEX also keeps a daily count of what your use of these models cost, to show what is left of the day.`,
          `December 15, 2026 \u2014 DAEX Free Models: described Gravity's terms that take effect on December 18, 2026. They let Gravity collect, keep and use everything a DAEX Free Models chat sends the model, and the model's replies, for any lawful business purpose.`,
          `December 13, 2026 \u2014 Updated the website host to Cloudflare and described the GitHub star count, Product Hunt badge and existing X conversion tracking.`,
          `December 4, 2026 \u2014 DAEX Cloud Macs run on NoMac's service. This policy named NoMac only for DAEX Cloud iPhones, and said that all DAEX Cloud computers run on servers from Agent 37.`,
          `December 1, 2026: Emails and sign-ups. Besides the getting-started email, DAEX may send a few other emails about using DAEX: a reminder when you have not used it for a few weeks, a weekly summary of your DAEX Cloud use, and tips after you start. DAEX picks who gets them from your account and its use of DAEX Cloud (and, for a one-time reminder, the last time your account used a DAEX app in product analytics). Each kind can be turned off on its own, and the unsubscribe link can stop them all. The sign-up event now also records where you signed up (desktop, iPhone, web, CLI or the website) and, when you came from the website, which kind of site sent you there (for example a search engine), from short fixed lists.`,
          `December 1, 2026 \u2014 DAEX Free Models: a request of a DAEX Free Models chat may go through OpenRouter to another model provider instead of Gravity. That provider gets what the chat sends the model and not your IP address, your email or any detail of your account. This applies only after you agree to the updated DAEX Free Models notice.`,
          `November 30, 2026 \u2014 Ads in DAEX Cloud chats: a chat that made a lane on a DAEX Cloud computer now counts as a chat that uses DAEX Cloud, on any of your computers, and may show an ad for that lane; DAEX then sends Gravity that chat's last messages (never the lane's), as for any chat with ads, and only when an ad for the lane is due. During a long reply, an ad may show above the prompt box every few minutes, one at a time, and DAEX sends Gravity the reply so far. DAEX's record of each use now covers these ad requests, and where ads start on and you have not answered, DAEX keeps when a screen last showed a computer's chats (the device type and operating system, never an IP address).`,
          `November 28, 2026 \u2014 \u201cSponsored cards on the DAEX Cloud Free plan\u201d is now \u201cAds in DAEX Cloud chats\u201d: it covers ads on every plan for accounts that have them on, the lower DAEX Cloud price with ads, and DAEX Free Models, which Gravity hosts and ads pay for. In California and the other countries where DAEX offers ads, DAEX asks first. What Gravity receives for an ad is unchanged.`,
          "November 25, 2026 \u2014 Deleting your account now also deletes the list of computers you signed in to DAEX on, the DAEX Cloud computers' logs, your lane shares and what DAEX's relays keep for the account, and the deletion runs again during the next day; the computers' usage and cost stay under a one-way hash, without names.",
          "November 25, 2026 \u2014 Free Small computers for sponsored cards now need the cards turned on, or a DAEX Cloud chat opened, from the United States in the last 7 days; outside the United States, Small uses credits after that. DAEX keeps the time of the latest one, and the network it came from, while the cards are on.",
          "November 25, 2026 \u2014 Sponsored cards on the DAEX Cloud Free plan: in the United States, except California, the cards start on and you can turn them off; in California DAEX asks first. The section also covers Global Privacy Control, turning the cards back on in two steps, and the free Small computers the cards pay for.",
          "November 24, 2026 \u2014 Added \u201cSponsored cards on the DAEX Cloud Free plan\u201d: Gravity is DAEX\u2019s ad partner, and that section lists what it receives.",
          "November 24, 2026 \u2014 Rewrote this policy to list everything DAEX collects, without changing what DAEX collects. Added: copying of GitHub CLI and AI tool logins to your account, the vaults and how they are encrypted, the sync data the account server keeps, Smart decisions and the text it sends to OpenCode and TypeSafe, the log lines attached to error reports, automatic diagnostic reports, the daily usage report, the device ID, the relay not being end-to-end encrypted, DAEX Cloud data, the weather widget, and the full list of companies. Corrected earlier statements that were wrong: that prompts stay on your computer by default, that error reports do not include chat text, that diagnostic logs are shared only when you choose, that analytics starts with only a random installation ID, that the iPhone app honors an earlier opt-out, and that turning analytics off is possible in the apps.",
          "November 17, 2026 \u2014 Removed the Freebuff advertising pixel from this website, and its entry in this policy.",
          "November 14, 2026 \u2014 Passwords & Secrets became one vault in your account, on by default; secrets saved before were moved in without a question. This policy did not say so until November 24.",
          "November 12, 2026 \u2014 DAEX started copying the GitHub CLI login to your account, and the account started to keep the list of your projects with their folder paths. This policy did not say so until November 24.",
          "November 10, 2026 \u2014 DAEX started copying AI tool logins to your account for DAEX Cloud. This policy did not say so until November 24.",
          "October 29, 2026 \u2014 Website analytics became on by default, with the switch on this page. Before, the site asked first.",
          "October 21, 2026 \u2014 Smart decisions (Jev) started, on by default. This policy did not say so until November 24.",
          "October 20, 2026 \u2014 Added the Freebuff advertising pixel to this website, with an entry in this policy. It recorded visits, kept the click ID from a Freebuff ad link, and reported download and install-copy clicks. It was removed on November 17.",
          "October 14, 2026 \u2014 The iPhone app stopped honoring an analytics opt-out stored by an earlier version.",
          "October 13, 2026 \u2014 DAEX removed the in-app switches for product analytics and automatic diagnostic reports from the desktop app, and the analytics prompt and switch from the iPhone app, and started Sentry error reports on every surface. This policy then said to use DO_NOT_TRACK=1 instead of the switches.",
        ],
      },
    ],
  },
  {
    id: "contact",
    title: "Contact",
    body: [
      `Questions about privacy or data handling: ${CONTACT_EMAIL}.`,
    ],
  },
];

function AnalyticsPreferenceControl() {
  const [enabled, setEnabled] = useState(() => isMarketingAnalyticsEnabled());

  useEffect(() => onMarketingAnalyticsPreferenceChange(setEnabled), []);

  return (
    <div className="mt-4 flex flex-col gap-3 rounded-xl border border-border/70 bg-bg/50 p-4 sm:flex-row sm:items-center sm:justify-between">
      <div>
        <div className="text-sm font-semibold text-fg">Website analytics</div>
        <div className="mt-1 text-xs text-muted-fg">
          {enabled ? "On \u2014 allowlisted, capped events, session replay and heatmaps are sent." : "Off \u2014 no website analytics events are sent."}
        </div>
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={enabled}
        className="focus-ring inline-flex min-w-36 items-center justify-center rounded-lg border border-border bg-card px-4 py-2 text-sm font-semibold text-fg hover:bg-muted/70"
        onClick={() => setMarketingAnalyticsEnabled(!enabled)}
      >
        Turn analytics {enabled ? "off" : "on"}
      </button>
    </div>
  );
}

export function PrivacyPage() {
  useDocumentTitle("DAEX Privacy");

  return (
    <Page>
      <section className="py-16 sm:py-20">
        <Container>
          <Reveal>
            <h1 className="text-4xl font-semibold tracking-tight text-fg sm:text-5xl">Privacy</h1>
            <p className="mt-3 text-sm text-muted-fg">
              Last updated {LAST_UPDATED} &#183;{" "}
              <a className="focus-ring rounded-md text-fg underline underline-offset-2" href="#changes">
                What changed
              </a>
            </p>
            <p className="mt-6 max-w-2xl text-sm leading-relaxed text-muted-fg">
              This page explains what data DAEX (formerly ADE) collects, where it goes, how long it is kept, and the choices you have.
              It covers the desktop app, its background service, DAEX on the web, DAEX Cloud, the iPhone app, the DAEX
              command line and this website.
            </p>
          </Reveal>

          {/* Some sections are taller than four phone screens, so any visible part reveals one. */}
          <div className="mt-10 grid gap-6">
            {sections.map((section, index) => (
              <Reveal key={section.id} delay={Math.min(index * 0.04, 0.2)} amount="some">
                <div id={section.id} className="scroll-mt-24 rounded-[22px] border border-border bg-card/60 p-6 shadow-glass-sm">
                  <h2 className="text-sm font-semibold text-fg">{section.title}</h2>
                  <div className="mt-3 space-y-3 text-sm leading-relaxed text-muted-fg">
                    {section.body.map((block, i) =>
                      typeof block === "string" ? (
                        <p key={i}>{block}</p>
                      ) : (
                        <ul key={i} className="list-disc space-y-1.5 pl-5">
                          {block.list.map((item) => (
                            <li key={item}>{item}</li>
                          ))}
                        </ul>
                      )
                    )}
                    {section.analyticsControl ? <AnalyticsPreferenceControl /> : null}
                  </div>
                </div>
              </Reveal>
            ))}
          </div>
        </Container>
      </section>
    </Page>
  );
}
