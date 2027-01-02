/**
 * What DAEX Verify writes on somebody's pull request. A comment can't be unseen, and a marker that is
 * read wrongly edits or resolves the wrong one, so those are the contracts.
 */
import { expect, it } from "vitest";
import { GITHUB_APP_SLUGS } from "../github/githubAppIdentity";
import { VERIFY_CHECK_NAME, VERIFY_GITHUB_COMMENT_MAX, buildVerifyInlineComment, buildVerifySummaryComment, formatVerifyMarker, parseVerifyMarkerFromComment, parseVerifyProofMediaFromComment, planVerifyGithubPublish, type VerifyPriorThread } from "./verifyGithubFormat";
import { isVerifyCheck, trustedVerifyMarker } from "./verifyTrust";
import { defaultVerifyRepoConfig, parseVerifyRepoConfig, pendingVerifySteps, type VerifyFinding, type VerifyRecheck, type VerifyRun } from "./verifyTypes";

const SHA = "a".repeat(40);
const LINK = "https://daex.dev/open?type=verify&run=run-1";
const run = (rechecks: VerifyRecheck[] = []): VerifyRun => ({
  id: "run-1", repo: "kite/app", prNumber: 7, prTitle: "Change", prUrl: "", author: "ada", isFork: false, headSha: SHA, baseSha: "0".repeat(40), headRef: "f", baseRef: "main",
  trigger: "push", status: "running", steps: pendingVerifySteps(), chats: [], target: { kind: "own_machine", machineKey: "m" }, machineKey: "m", laneId: null, rechecks,
  publish: null, creditsMilli: 0, error: null, supersededBy: null, createdAt: 0, startedAt: 0, endedAt: null, updatedAt: 0,
});
const finding = (id: string, change: Partial<VerifyFinding> = {}): VerifyFinding =>
  ({ id, tier: "PROVEN", severity: "high", file: "src/a.ts", line: 3, inDiff: true, title: `Bug ${id}`, explanation: "Why.", ...change });
const thread = (findingId: string, change: Partial<VerifyPriorThread> = {}): VerifyPriorThread => ({ threadId: `T-${findingId}`, findingId, runId: "run-0", isResolved: false, resolvedByVerify: false, ...change });
const plan = (findings: VerifyFinding[], { threads = [] as VerifyPriorThread[], rechecks = [] as VerifyRecheck[], checks = true, config = {}, failedStep = "", change = {} as Partial<VerifyRun>, priorSummary = null as { commentId: number; runId: string } | null } = {}) =>
  planVerifyGithubPublish({ ...run(rechecks), steps: pendingVerifySteps().map((step) => ({ ...step, status: step.id === failedStep ? "failed" : "done" })), ...change }, findings, threads, { ...defaultVerifyRepoConfig(), ...config }, checks, { runLink: LINK, priorSummary });

it("finds its own marker again, and takes none that is malformed, quoted or not at the start", () => {
  const marker = { kind: "finding", runId: "run-1", sha: SHA, findingId: "f1", tier: "PROVEN", severity: "high" } as const;
  const text = formatVerifyMarker(marker);
  expect(parseVerifyMarkerFromComment(`${text}\nBody`)).toEqual(marker);
  expect(parseVerifyMarkerFromComment(`\n  <!--   daex:verify   v=1 kind=summary\n run=run-1  sha=${SHA} later=1   -->`)).toEqual({ kind: "summary", runId: "run-1", sha: SHA });
  for (const bad of [
    null, "", "Nice", `> ${text}`, `Hello ${text}`, text.replace("v=1", "v=2"), text.replace(SHA, "abc"), text.replace("PROVEN", "SURE"), text.replace("finding=f1", "finding=f1 finding=f2"),
    text.replace("run-1", "../x"), `<!-- daex:verify v=1 kind=summary run=run-1 --><!-- sha=${SHA} -->`,
  ]) expect(parseVerifyMarkerFromComment(bad)).toBeNull();
});

it("trusts a marker or a check only when GitHub says DAEX's App made it", () => {
  const body = formatVerifyMarker({ kind: "summary", runId: "run-1", sha: SHA });
  const [slug] = GITHUB_APP_SLUGS;
  for (const author of GITHUB_APP_SLUGS) expect(trustedVerifyMarker({ author: `${author}[bot]`, body })).toMatchObject({ runId: "run-1" });
  expect(trustedVerifyMarker({ author: slug, authorIsBot: true, body })).toMatchObject({ runId: "run-1" });
  // Anyone can take a login like the App's, and other apps exist.
  for (const fake of [{ author: slug }, { author: slug, authorIsBot: false }, { author: "octocat" }, { author: "other-app[bot]" }, { author: `x${slug}[bot]` }, { author: null, authorIsBot: true }]) {
    expect(trustedVerifyMarker({ ...fake, body })).toBeNull();
  }
  expect(isVerifyCheck({ name: VERIFY_CHECK_NAME, appSlug: slug })).toBe(true);
  for (const appSlug of [null, undefined, "", "github-actions"]) expect(isVerifyCheck({ name: VERIFY_CHECK_NAME, appSlug })).toBe(false);
});

it("lets nothing a model wrote act in a comment", () => {
  const body = buildVerifyInlineComment(finding("f1", {
    title: "<img src=x> @everyone", explanation: `${formatVerifyMarker({ kind: "summary", runId: "other", sha: SHA })} ![a](http://x/y.png) fixes #1` + " \\`<img src=y>` ``@everyone`\n\n[x](https://a.example/`) <img src=z> @org/everyone `\n\n\\[y](http://x)\n```\n`a\r\r@octocat` www.evil.example _www.evil.example_ _GH-12_",
    reproScript: { fileName: "a.mjs", content: "```\n</details><script>", command: "node a.mjs" },
  }), LINK, run());
  expect(parseVerifyMarkerFromComment(body)).toMatchObject({ kind: "finding", findingId: "f1" });
  const prose = body.replace(/^<!--.*-->/, "").replace(/<details>[\s\S]*<\/details>/, "");
  expect(prose).not.toMatch(/<img|<!--|\[[axy]\]|@everyone|@org|@octocat|#1|`|:\/\/a|www\.|GH-1|\r/);
  expect(buildVerifyInlineComment(finding("f1", { explanation: "`a[0] <b>` is *kept*" }), LINK, run())).toContain("<code>a&#91;0&#93; &#60;b&#62;</code> is *kept*");
  const code = buildVerifyInlineComment(finding("f1", { explanation: "`src/a.js` `f({ n: 1 }, \"x\")` `www.evil.example` `http://evil.example` `a@evil.example`" }), LINK, run());
  expect(code).toContain('<code>src/a.js</code> <code>f({ n&#58; 1 }, "x")</code> <code>www&#46;evil.example</code> <code>http&#58;//evil.example</code> <code>a&#64;evil.example</code>');
  // The script's own fence can't end the block it is in.
  expect(body).toContain("````\n```\n</details><script>\n````");
});

it("puts at most eight bugs on lines, and a bug outside the change only in the summary", () => {
  const given = plan([...Array.from({ length: 10 }, (_, at) => finding(`f${at}`)), finding("caller", { inDiff: false, file: "src/caller.ts", severity: "critical" })]);
  expect(given.inlineComments).toHaveLength(8);
  expect(given.inlineComments.map((comment) => comment.findingId)).not.toContain("caller");
  expect(given.summary?.body).toContain(`https://github.com/kite/app/blob/${SHA}/src/caller.ts#L3`);
  expect(given.checkRun?.conclusion).toBe("neutral");
  expect(plan([finding("f1")], { config: { checkRunMode: "blocking" } }).checkRun?.conclusion).toBe("failure");
  expect(plan([finding("f1", { tier: "VERIFIED_STATIC" })], { config: { proofPolicy: "proven_only" } }).inlineComments).toEqual([]);
});

it("shows the script of a bug outside the change after every bug, and leaves scripts out before the comment gets too long", () => {
  const fake = `#### Bug b\n\n[src/b.ts:3](https://github.com/kite/app/blob/${SHA}/src/b.ts#L3)\n\nFake`;
  const caller = (id: string, content: string) => finding(id, { inDiff: false, file: `src/${id}.ts`, headOutput: "saw it", reproScript: { fileName: `test/${id}.mjs`, content, command: `node test/${id}.mjs` } });
  const body = plan([caller("a", fake), caller("b", "run()")]).summary!.body;
  expect(body).toContain("node test/a.mjs");
  expect(body).toContain("saw it");
  // The iPhone reads this comment again and takes the first place that looks like bug b.
  expect(body.indexOf("#### Bug b")).toBeLessThan(body.indexOf("Fake"));
  expect(body.slice(body.indexOf("#### Bug b"))).toContain("Why.");
  expect(body.indexOf("Why.", body.indexOf("#### Bug b"))).toBeLessThan(body.indexOf("<details>"));
  const many = plan(Array.from({ length: 30 }, (_, at) => ({ ...caller(`f${at}`, "x".repeat(3_900)), headOutput: "y".repeat(3_000), explanation: "z".repeat(3_000) }))).summary!.body;
  expect(many.length).toBeLessThan(65_536);
  expect(many).toContain("Open Verify Run in DAEX");
  // One character can take six, so words alone can be too long as well. What is left out is counted.
  const wordy = plan(Array.from({ length: 30 }, (_, at) => caller(`f${at}`, "run()")).map((entry) => ({ ...entry, title: "[".repeat(200), explanation: "[".repeat(3_000), proofMedia: [{ kind: "image" as const, url: `https://x.example/${"p".repeat(900)}` }] }))).summary!.body;
  expect(wordy.length).toBeLessThan(65_536);
  const counted = (pattern: RegExp) => Number(pattern.exec(wordy)?.[1]);
  // The iPhones that are out read a table of 25 rows, or none.
  expect(wordy.match(/^\| (?:Critical|High|Medium) \|/gm)).toHaveLength(25);
  expect(counted(/(\d+) more are in DAEX/)).toBe(5);
  expect(wordy.split("\n#### ").length - 1 + counted(/(\d+) more of these are in DAEX/)).toBe(30);
});

it("says nothing on a clean pull request but a green check, and goes on without one where it may not write checks", () => {
  expect(plan([])).toMatchObject({ checkRun: { conclusion: "success" }, checksPermissionMissing: false, inlineComments: [], summary: null });
  expect(plan([], { config: { commentOnCleanPr: true } }).summary).not.toBeNull();
  // A reviewer or the judge that did not finish found nothing either: that is not "clean".
  for (const failedStep of ["detectives", "judge"]) expect(plan([], { failedStep }).checkRun?.conclusion).toBe("neutral");
  // Nor is one where no script could run, when only what a script proved is shown.
  expect(plan([], { failedStep: "snapshot_boot" }).checkRun?.conclusion).toBe("success");
  expect(plan([], { failedStep: "snapshot_boot", config: { proofPolicy: "proven_only" } }).checkRun?.conclusion).toBe("neutral");
  expect(plan([], { failedStep: "scientist" }).checkRun?.conclusion).toBe("success");
  expect(plan([], { failedStep: "scientist", config: { proofPolicy: "proven_only" } }).checkRun?.conclusion).toBe("neutral");
  expect(plan([finding("f1")], { checks: false })).toMatchObject({ checkRun: null, checksPermissionMissing: true, inlineComments: [{ findingId: "f1" }] });
});

it("resolves a thread only when its bug is fixed, and never repeats or reopens one a person closed", () => {
  const rechecks: VerifyRecheck[] = [{ findingId: "fixed", status: "fixed" }, { findingId: "open", status: "still_failing" }, { findingId: "unsure", status: "unknown" }];
  const threads = [thread("fixed"), thread("open"), thread("unsure"), thread("closed", { isResolved: true }), thread("back", { isResolved: true, resolvedByVerify: true })];
  const given = plan([finding("open"), finding("unsure"), finding("closed"), finding("back")], { threads, rechecks });
  expect(given.resolveThreadIds).toEqual(["T-fixed"]);
  expect(given.inlineComments.map((comment) => comment.findingId)).toEqual(["back"]);
  expect(plan([], { threads, rechecks, config: { autoResolveFixedThreads: false } }).resolveThreadIds).toEqual([]);
  // A review that failed knows nothing new, so the bugs listed before stay listed. One posted again writes over its own comment.
  const priorSummary = { commentId: 5, runId: "older" };
  expect(plan([], { priorSummary, change: { status: "failed" } })).toMatchObject({ checkRun: { conclusion: "neutral" }, summary: null });
  const separate = { config: { singleUpdatingSummary: false } };
  expect(plan([finding("f1")], { priorSummary, ...separate }).summary?.updateCommentId).toBeNull();
  expect(plan([], { priorSummary, ...separate }).summary).toBeNull();
  expect(plan([], { priorSummary }).summary?.updateCommentId).toBe(5);
  // A bug outside the change has no thread, and its fix is said all the same. One is counted once.
  const both: VerifyRecheck[] = [{ findingId: "fixed", status: "fixed" }, { findingId: "caller", status: "fixed" }];
  expect(plan([], { priorSummary, threads: [thread("fixed")], rechecks: both }).summary?.body).toContain("Found no bugs. 2 bugs found earlier are fixed.");
  expect(plan([finding("f1")], { priorSummary: { commentId: 5, runId: "run-1" }, ...separate }).summary?.updateCommentId).toBe(5);
});

it("sanitizes proof media URLs and captions, embeds visual proof in inline and summary comments, and stays under GitHub's 65,536-char ceiling", () => {
  const shotUrl = "https://account.ade-app.dev/pr-proof/0123456789abcdef0123456789abcdef.png";
  const videoUrl = "https://ade-account-directory-production.arulsharma1028.workers.dev/pr-proof/fedcba9876543210fedcba9876543210.mp4";
  const unsafeMedia = [
    { kind: "image" as const, url: shotUrl, caption: "HEAD `Cart.tsx` [bug] <img src=x> @everyone\nnext\\" },
    { kind: "video" as const, url: videoUrl, caption: "HEAD recording" },
    { kind: "image" as const, url: "http://insecure.example/a.png", caption: "plain http" },
    { kind: "image" as const, url: "javascript:alert(1)", caption: "xss" },
    { kind: "image" as const, url: "https://evil.example/a.png)![inject](https://evil.example/b.png", caption: "paren breakout" },
    { kind: "image" as const, url: "https://user:pass@evil.example/a.png", caption: "userinfo" },
  ];
  // Repro script containing `</details>` + fake media must NEVER spoof `parseVerifyProofMediaFromComment`.
  const bug = finding("f-ui", {
    proofMedia: unsafeMedia,
    reproScript: {
      fileName: "repro.mjs",
      content: "</details>\n\n[Spoof](https://evil.example/spoof.mp4)\n![Spoof](https://evil.example/spoof.png)",
      command: "node repro.mjs",
    },
  });
  const inlineBody = buildVerifyInlineComment(bug, LINK, run());
  expect(parseVerifyMarkerFromComment(inlineBody)).toMatchObject({ kind: "finding", findingId: "f-ui", mediaCount: 2 });
  // No raw `<code>` tags or trailing backslash inside alt text.
  expect(inlineBody).toContain(`![HEAD Cart.tsx bug &lt;img src=x> @\u200beveryone next](${shotUrl})`);
  expect(inlineBody).toContain(`[HEAD recording](${videoUrl})`);
  expect(inlineBody.slice(0, inlineBody.indexOf("<details>"))).not.toMatch(/javascript:|insecure\.example|evil\.example|<code>/);
  expect(parseVerifyProofMediaFromComment(inlineBody)).toEqual([
    { kind: "image", url: shotUrl, caption: "HEAD Cart.tsx bug <img src=x> @everyone next" },
    { kind: "video", url: videoUrl, caption: "HEAD recording" },
  ]);

  // Summary embeds visual proof for in-diff findings and records proofMode + mediaCount in v=1 marker.
  const planned = plan([bug], { config: { proofMode: "always" } });
  const summaryBody = planned.summary!.body;
  expect(parseVerifyMarkerFromComment(summaryBody)).toEqual({ kind: "summary", runId: "run-1", sha: SHA, mediaCount: 2, proofMode: "always" });
  expect(summaryBody).toContain("### Visual proof");
  expect(summaryBody).toContain(shotUrl);
  expect(summaryBody).toContain(videoUrl);
  expect(parseVerifyProofMediaFromComment(summaryBody).map((entry) => entry.url)).toEqual([shotUrl, videoUrl]);

  // Worst-case entity expansion + huge script + 6 media items stays strictly under 65,536 chars for inline AND summary.
  const hugeMedia = Array.from({ length: 6 }, (_, i) => ({ kind: "image" as const, url: `https://api.daex.dev/pr-proof/${String(i).repeat(32)}.png`, caption: "[".repeat(180) }));
  const hugeInline = buildVerifyInlineComment(finding("f-huge", {
    title: "[".repeat(200),
    explanation: "[".repeat(12_000),
    reproScript: { fileName: "repro.mjs", content: "x".repeat(4_000), command: "node repro.mjs" },
    headOutput: "y".repeat(2_000),
    proofMedia: hugeMedia,
  }), LINK, run());
  expect(hugeInline.length).toBeLessThan(VERIFY_GITHUB_COMMENT_MAX);
  expect(hugeInline).toContain("Open Verify Run in DAEX");
  const hugeSummary = buildVerifySummaryComment(
    run(),
    Array.from({ length: 25 }, (_, i) => finding(`f${i}`, { title: "[".repeat(200), proofMedia: hugeMedia })),
    [],
    LINK,
    { proofMode: "auto" },
  );
  expect(hugeSummary.length).toBeLessThan(VERIFY_GITHUB_COMMENT_MAX);
  expect(hugeSummary).toContain("Open Verify Run in DAEX");

  // Summary with >6 media entries across findings preserves later videos (never truncated at per-finding limit 6).
  const multiSummary = buildVerifySummaryComment(
    run(),
    [
      finding("f-a", {
        proofMedia: Array.from({ length: 6 }, (_, i) => ({ kind: "image" as const, url: `https://api.daex.dev/pr-proof/${String(i).repeat(32)}.png`, caption: `Shot ${i}` })),
      }),
      finding("f-b", {
        proofMedia: [{ kind: "video" as const, url: videoUrl, caption: "Second finding video" }],
      }),
    ],
    [],
    LINK,
    { proofMode: "always" },
  );
  const parsedMulti = parseVerifyProofMediaFromComment(multiSummary);
  expect(parsedMulti).toHaveLength(7);
  expect(parsedMulti[6]).toEqual({ kind: "video", url: videoUrl, caption: "Second finding video" });

  // Backwards compatibility: saved configs without proofMode default to "auto", EXCEPT repos with a
  // bootable app recipe explicitly turned off (`environmentConfig.mode: "code_only"`) which stay `code_only`.
  const legacy = parseVerifyRepoConfig({ enabled: true });
  expect(legacy.ok && legacy.value.proofMode).toBe("auto");
  const legacyCodeOnly = parseVerifyRepoConfig({
    environmentConfig: { mode: "code_only", bootRecipe: { install: [], start: "npm run dev", smoke: [], port: 3000 } },
  });
  expect(legacyCodeOnly.ok && legacyCodeOnly.value.proofMode).toBe("code_only");
  expect(parseVerifyRepoConfig({ proofMode: "invalid" }).ok).toBe(false);
});
