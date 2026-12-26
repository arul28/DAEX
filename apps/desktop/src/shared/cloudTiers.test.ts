import { describe, expect, it } from "vitest";
import type { CloudCatalog } from "../../../account-directory/src/cloud/contract";
import { askedSize, cloudCatalog, keepsItsDisk, launchSizeFields, sizeOfKey, type CloudSize } from "../../../account-directory/src/cloud/plans";
import { automationCloudWithSize } from "./automationCloud";
import {
  cloudAllSizes,
  cloudKindRuns,
  cloudOfferedSize,
  cloudShapeOfSizeId,
  cloudSizeFields,
  cloudSizeIdOf,
  cloudSizeKinds,
  cloudSizeOfFields,
  cloudSizeOfWord,
  cloudSizeRequest,
  cloudSizeWithMoreMemory,
  cloudSizeWordOf,
  cloudTierHoldsDisk,
  cloudTiers,
  type CloudSizeAsk,
  type CloudSizeId,
} from "./cloudTiers";

/** Sizes only computers that already run at them keep: the server never offers them. */
const LEGACY = ["vm-2x4", "vm-4x32"];

/** This server's own catalog with exactly these sizes offered, whatever `plans.ts` offers today. */
function catalogOffering(offered: (size: CloudCatalog["sizes"][number]) => boolean): CloudCatalog {
  const catalog = cloudCatalog({ pro: true, max: true }, "pro", { v3: { smallFullMilli: 0, freeSmallMilli: 500, discountPct: 20 } });
  return { ...catalog, sizes: catalog.sizes.map((size) => ({ ...size, offered: offered(size) })) };
}
const ALL_EIGHT = catalogOffering((size) => !LEGACY.includes(size.id!));
const FOUR = catalogOffering((size) => size.tier !== null);
/** A server from before sizes had ids: its four tiers and nothing else. */
const OLD_SERVER: CloudCatalog = {
  ...FOUR,
  sizes: FOUR.sizes.filter((size) => size.tier).map(({ id: _id, offered: _offered, ...size }) => size),
};

const steps = (catalog: CloudCatalog) => cloudSizeKinds(cloudTiers(catalog)).map((kind) => [kind.label, ...kind.sizes.map((size) => size.id)]);

describe("the sizes a catalog offers, as the pickers step through them", () => {
  it.each<[string, CloudCatalog, string[][]]>([
    ["all eight", ALL_EIGHT, [["Standard", "small", "medium", "c-4x16", "c-4x32"], ["Full", "vm-2x8", "large", "xlarge", "vm-8x32"]]],
    ["the four tiers", FOUR, [["Standard", "small", "medium"], ["Full", "large", "xlarge"]]],
    ["an older server's four, with no ids", OLD_SERVER, [["Standard", "small", "medium"], ["Full", "large", "xlarge"]]],
  ])("%s", (_label, catalog, expected) => {
    expect(steps(catalog)).toEqual(expected);
  });

  it("leaves out a kind of computer this app doesn't know, whatever the server says of it", () => {
    const later = { type: "gpu", cpu: 8, memoryGb: 64, multiplierMilli: 9000, offered: true } as unknown as CloudCatalog["sizes"][number];
    const catalog = { ...ALL_EIGHT, sizes: [...ALL_EIGHT.sizes, later] };
    expect(cloudAllSizes(catalog)).toEqual(cloudAllSizes(ALL_EIGHT));
    expect(cloudSizeOfWord(catalog, "512gb")).toEqual(cloudSizeOfWord(ALL_EIGHT, "512gb"));
  });

  // A full 2 CPU, 8 GB computer has Large's memory, and too small a disk for a Windows VM.
  it("names the size a Windows VM needs only while a smaller full one is offered", () => {
    const runs = (catalog: CloudCatalog) => cloudKindRuns(cloudSizeKinds(cloudTiers(catalog)).find((kind) => kind.type === "vm")!);
    expect(runs(ALL_EIGHT)).toContain("from Large");
    expect(runs(FOUR)).not.toContain("from Large");
  });

  it("knows a hidden or legacy size a computer runs at, and never offers it", () => {
    expect(cloudAllSizes(FOUR).find((size) => size.id === "vm-4x32")).toMatchObject({ cpu: 4, memoryGb: 32, diskMaxGb: 60, multiplierMilli: 7200, offered: false });
    expect(cloudOfferedSize(FOUR, "vm-4x32")?.id).toBe("xlarge");
    expect(cloudOfferedSize(FOUR, "c-4x16")?.id).toBe("medium");
    expect(cloudOfferedSize(ALL_EIGHT, "c-4x16")?.id).toBe("c-4x16");
  });
});

describe("a size on the wire", () => {
  const ids = cloudAllSizes(ALL_EIGHT).map((size) => size.id);

  // The server reads both forms; a computer or an app that knows only tiers reads `sizeId`.
  it.each(ids)("%s reaches the server as itself, and an older reader as its nearest tier", (id) => {
    const request = cloudSizeRequest(id);
    const size = askedSize(request);
    expect(size).toMatchObject(cloudShapeOfSizeId(id));
    const fields = cloudSizeFields(id);
    expect(fields).toEqual(launchSizeFields(size as CloudSize));
    expect(cloudSizeOfFields(fields)).toBe(id);
  });

  it("reads one name for a shape that has a tier, and nothing from a word that is no size", () => {
    expect(cloudSizeIdOf("c-4x8")).toBe("medium");
    expect(cloudSizeOfFields({ sizeId: "xlarge" })).toBe("xlarge");
    for (const word of ["huge", "c-0x4", "mac", "4x16", null]) expect(cloudSizeIdOf(word)).toBeNull();
  });

  // The run cap is what stops a runaway rule from using up the account's credits.
  it("changes an automation's size and nothing else it holds", () => {
    const rule = { ...cloudSizeFields("c-4x16"), maxRunsPerHour: 2, keepComputer: true };
    const kept = { maxRunsPerHour: 2, keepComputer: true };
    expect(automationCloudWithSize(rule, "large")).toEqual({ ...kept, sizeId: "large" });
    expect(automationCloudWithSize(rule, "vm-8x32")).toEqual({ ...kept, ...cloudSizeFields("vm-8x32") });
    expect(automationCloudWithSize(rule, null)).toEqual(kept);
  });
});

describe("a disk bigger than a size's cap", () => {
  // The picker greys out exactly what the server refuses: a grown disk stays on its own kind with no less memory, and legacy 4x32 may step down to X-Large.
  it("fits where the server's keepsItsDisk keeps it", () => {
    const sizes = cloudAllSizes(ALL_EIGHT);
    for (const from of sizes) {
      for (const to of sizes) {
        for (const diskGb of [to.diskMaxGb!, to.diskMaxGb! + 4]) {
          const server = diskGb <= to.diskMaxGb! || keepsItsDisk({ type: from.type, cpu: from.cpu, memory_gb: from.memoryGb }, sizeOfKey(to.shapeId)!);
          expect(cloudTierHoldsDisk(to, diskGb, from), `${from.id} with ${diskGb} GB to ${to.id}`).toBe(server);
        }
      }
    }
  });
});

describe("the size an agent asks for when memory runs out", () => {
  it.each<[string, "default" | "vm", number, CloudCatalog, CloudSizeId | null]>([
    ["Medium, 16 GB standard offered", "default", 7.7, ALL_EIGHT, "c-4x16"],
    ["Medium, 16 GB standard hidden: the full computer", "default", 7.7, FOUR, "xlarge"],
    ["Medium on an older server", "default", 7.7, OLD_SERVER, "xlarge"],
    ["Small", "default", 3.8, ALL_EIGHT, "medium"],
    ["standard 32 GB, nothing bigger", "default", 31.3, ALL_EIGHT, null],
    ["X-Large", "vm", 15.7, ALL_EIGHT, "vm-8x32"],
    ["X-Large, 32 GB hidden: never the legacy one", "vm", 15.7, FOUR, null],
  ])("%s", (_label, type, memoryGb, catalog, expected) => {
    expect(cloudSizeWithMoreMemory(type, memoryGb, cloudTiers(catalog))?.id ?? null).toBe(expected);
  });
});

describe("a size named by --size, --shape, or --type with --memory", () => {
  const MEDIUM = { type: "default", cpu: 4, memoryGb: 8 };
  it.each<[string, CloudSizeAsk, CloudCatalog, CloudSizeId | null]>([
    ["--size as it always was", { size: "X-Large" }, FOUR, "xlarge"],
    ["--type container --memory 16", { type: "container", memoryGb: 16 }, ALL_EIGHT, "c-4x16"],
    ["--type container --memory 16 while it is hidden", { type: "container", memoryGb: 16 }, FOUR, null],
    ["--type vm --memory 8: the CPUs it has", { type: "vm", memoryGb: "8" }, ALL_EIGHT, "large"],
    ["--type vm --memory 8 with the four tiers", { type: "vm", memoryGb: "8" }, FOUR, "large"],
    ["--type full keeps the memory it has", { type: "full" }, FOUR, "large"],
    ["--memory 16: its own kind first", { memoryGb: "16gb" }, ALL_EIGHT, "c-4x16"],
    ["--memory 16: the full computer when its kind has none", { memoryGb: 16 }, FOUR, "xlarge"],
    ["--shape of a tier", { shape: "vm-4x8" }, FOUR, "large"],
    ["--shape of a legacy size", { shape: "vm-4x32" }, ALL_EIGHT, null],
  ])("%s", (_label, ask, catalog, expected) => {
    const answer = cloudSizeOfWord(catalog, cloudSizeWordOf(ask), MEDIUM);
    expect(answer.size?.id ?? null).toBe(expected);
    if (!expected) expect(answer.error).toMatch(/Sizes: small/);
  });

  // An agent on a Large that asks for what it has must not get half its CPUs.
  it.each<[string, CloudSizeAsk, { type: string; cpu: number; memoryGb: number } | null, CloudSizeId]>([
    ["--type full on a Large", { type: "full" }, { type: "vm", cpu: 4, memoryGb: 8 }, "large"],
    ["--memory 8 on a Large", { memoryGb: 8 }, { type: "vm", cpu: 4, memoryGb: 8 }, "large"],
    ["--memory 8 on a full 2 CPU computer", { memoryGb: 8 }, { type: "vm", cpu: 2, memoryGb: 8 }, "vm-2x8"],
    ["--type full on a Small", { type: "full" }, { type: "default", cpu: 2, memoryGb: 4 }, "vm-2x8"],
    ["--memory 16 on a full 8 CPU computer: none has as many", { memoryGb: 16 }, { type: "vm", cpu: 8, memoryGb: 32 }, "xlarge"],
    ["--type full for a new computer", { type: "full" }, null, "vm-2x8"],
  ])("never gives up CPUs unasked: %s", (_label, ask, from, expected) => {
    expect(cloudSizeOfWord(ALL_EIGHT, cloudSizeWordOf(ask), from).size?.id).toBe(expected);
  });

  it.each<[CloudSizeAsk, RegExp]>([
    [{ size: "large", type: "vm" }, /Name the size once/],
    [{ size: "large", memoryGb: 16 }, /Name the size once/],
    [{ size: "large", shape: "vm-4x8" }, /Name the size once/],
    [{ shape: "c-4x16", memoryGb: 16 }, /Name the size once/],
    [{ size: "huge" }, /--size must be one of/],
    [{ shape: "medium" }, /--shape takes a size's own id/],
    [{ type: "mac" }, /--type must be/],
    [{ memoryGb: "lots" }, /--memory takes a whole number/],
  ])("refuses %j", (ask, message) => {
    expect(() => cloudSizeWordOf(ask)).toThrow(message);
  });
});
