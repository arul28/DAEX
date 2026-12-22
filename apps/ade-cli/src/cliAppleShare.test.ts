import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { getAdeActionInputContract } from "../../desktop/src/main/services/adeActions/actionInputContracts";
import { buildCliPlan, parseCliArgs, readOnlyPlainFolderRefusal } from "./cli";
import { tryBuildAppleSharePlan } from "./cliAppleShare";

const helpers = () => ({
  rootArgs: () => ({}),
  laneId: "lane-1",
  createUsageError: (message: string) => new Error(message),
});
const plan = (args: string[]) => tryBuildAppleSharePlan("share", [...args], helpers());

describe("daex apple share fails closed", () => {
  it.each([
    [["--dryrun"], /unknown flag "--dryrun"/],
    [["--no-upload"], /unknown flag "--no-upload"/],
    [["--dry-run=true"], /does not take a value/],
    [["--path", "app", "crashes"], /share subcommand/],
    [["App.ipa", "Other.ipa"], /only one path/],
    [["--new", "--update", "https://appdrop.app/d/abcdef1234"], /pass only one/],
    [["--scheme"], /requires a value/],
    [["App.ipa", "--cloud"], /build options/],
    [["revoke", "--all", "abcdef1234"], /not both/],
    [["crashes", "--oops"], /unknown flag/],
    [["revoke", ""], /empty argument/],
    [["constructor"], null],
  ])("refuses %j before anything is uploaded", (args, message) => {
    if (message === null) {
      // A folder named like an Object.prototype key is a path, never a subcommand.
      expect(plan(args)).toMatchObject({ method: "shareApp", payload: { path: args[0] } });
      return;
    }
    expect(() => plan(args)).toThrow(message);
  });

  it("never lets a shared option swallow --dry-run on the real CLI", () => {
    for (const argv of [["apple", "share", "App.ipa", "--session", "--dry-run"], ["apple", "share", "revoke", "--lane", "--dry-run"]]) {
      const parsed = parseCliArgs(argv);
      expect(() => buildCliPlan(parsed.command, parsed.options)).toThrow(/requires a value/);
    }
  });

  it("routes --dry-run, revoke and crash to their non-publishing actions", () => {
    // Its own action, so an older runtime that ignores `dryRun` refuses instead of publishing.
    expect(plan(["--dry-run", "--path", "apps/mobile"])).toMatchObject({ method: "shareDryRun", formatter: "apple-share-dry-run", payload: { path: "apps/mobile" } });
    expect(plan(["revoke", "--dry-run"])).toMatchObject({ method: "shareRevoke", payload: { dryRun: true, laneId: "lane-1" } });
    expect(plan(["unlink", "https://appdrop.app/d/abcdef1234", "--forget"])).toMatchObject({ method: "shareRevoke", payload: { link: "https://appdrop.app/d/abcdef1234", forget: true } });
    expect(plan(["crash"])).toMatchObject({ method: "shareCrashes" });
    expect(plan(["--scheme", "Demo", "--label", "dev"])).toMatchObject({ method: "shareApp", payload: { scheme: "Demo", label: "dev" } });
    expect(plan(["--scheme", "Demo"])?.payload).not.toHaveProperty("dryRun");
  });

  it("sends each share action only fields its input contract accepts", () => {
    const build = ["--path", "app", "--cloud", "--scheme", "Demo", "--configuration", "Debug", "--xcode", "27", "--clean", "--force"];
    const link = ["--label", "dev", "--key", "k", "--update", "https://appdrop.app/d/abcdef1234"];
    for (const args of [
      [...build, ...link],
      [...build, "--new"],
      [...build, ...link, "--dry-run"],
      [...build, "--new", "--dry-run"],
      ["App.ipa", "--dry-run"],
      ["revoke", "abcdef1234", "--forget", "--dry-run"],
      ["revoke", "--all"],
      ["crashes", "abcdef1234", "--key", "k"],
      ["crashes", "--out", "logs"],
    ]) {
      const built = tryBuildAppleSharePlan("share", [...args], { ...helpers(), rootArgs: () => ({ projectRoot: "/app" }) })!;
      const accepted = getAdeActionInputContract("ios_simulator", built.method)?.publicKeys ?? [];
      expect(Object.keys(built.payload).filter((key) => !accepted.includes(key)), args.join(" ")).toEqual([]);
    }
    // A dry run still answers for the same target.
    expect(plan([...build, ...link, "--dry-run"])?.payload).toEqual({
      laneId: "lane-1", path: "app", preferCloud: true, manageKey: "k", updateLink: "https://appdrop.app/d/abcdef1234",
    });
  });
});

describe("read-only commands never register a plain folder as a project", () => {
  it("refuses a read in a folder with no git and no .daex, but lets a creating command and a git folder through", () => {
    const plain = fs.mkdtempSync(path.join(os.tmpdir(), "daex-plain-"));
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "daex-repo-"));
    fs.mkdirSync(path.join(repo, ".git"));
    try {
      const planFor = (argv: string[]) => {
        const parsed = parseCliArgs(argv);
        const built = buildCliPlan(parsed.command, { ...parsed.options, projectRoot: plain });
        if (built.kind !== "execute") throw new Error(`expected an execute plan for ${argv.join(" ")}`);
        return built;
      };
      expect(readOnlyPlainFolderRefusal(planFor(["apple", "status"]), plain)).toMatch(/not a DAEX project/);
      expect(readOnlyPlainFolderRefusal(planFor(["apple", "status"]), repo)).toBeNull();
      expect(readOnlyPlainFolderRefusal(planFor(["expo", "init", "my-app"]), plain)).toBeNull();
    } finally {
      fs.rmSync(plain, { recursive: true, force: true });
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});
