import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { adeCloudBinding } from "../../shared/adeCloud/binding";
import { useAppStore } from "../state/appStore";
import {
  claimHomePromptHandoff,
  clearHomePromptHandoff,
  getHomeSendCover,
  matchesHomePromptProjectTarget,
  queueHomePromptHandoff,
  subscribeHomePromptHandoffExpired,
} from "./homePromptHandoff";

// A prompt and the pane that should take it race each other. Losing the prompt,
// sending it twice, or giving it to another chat are the failures this guards.
const binding = adeCloudBinding({ accountProjectId: "ap_one", displayName: "one", gitOriginUrl: null, iconDataUrl: null });
const other = adeCloudBinding({ accountProjectId: "ap_two", displayName: "two", gitOriginUrl: null, iconDataUrl: null });
const at = (next: typeof binding | null) =>
  useAppStore.setState({ projectHydrated: true, projectBinding: next, isNewTabOpen: next === null, showWelcome: false });
const claimFor = (next: typeof binding) => claimHomePromptHandoff((handoff) =>
  handoff.target.kind === "project"
  && matchesHomePromptProjectTarget(handoff.target, { bindingKey: next.key, accountProjectId: next.projectId }));

describe("a prompt waiting for its project", () => {
  const returned: string[] = [];
  let stop = () => {};
  const send = () => queueHomePromptHandoff({
    text: "words",
    modelId: null,
    attachments: [],
    launch: { pick: { kind: "cloud", binding }, laneMode: "primary" } as never,
    target: { kind: "project", bindingKey: binding.key, accountProjectId: binding.projectId },
  });

  beforeEach(() => {
    vi.useFakeTimers();
    returned.length = 0;
    stop = subscribeHomePromptHandoffExpired((handoff) => returned.push(handoff.text));
    at(binding);
    send();
  });
  afterEach(() => {
    stop();
    clearHomePromptHandoff();
    vi.useRealTimers();
  });

  it("keeps waiting past a minute while that project is open, and is taken once by it alone", () => {
    vi.advanceTimersByTime(4 * 60_000);
    expect(returned).toEqual([]);
    expect(getHomeSendCover()?.slow).toBe(true);
    expect(claimFor(other)).toBeNull();
    expect(claimFor(binding)?.text).toBe("words");
    expect(claimFor(binding)).toBeNull();
    vi.advanceTimersByTime(10 * 60_000);
    expect(returned).toEqual([]);
  });

  it("goes back to Home once after the person leaves, and no chat can take it then", () => {
    vi.advanceTimersByTime(50_000);
    at(other);
    vi.advanceTimersByTime(15_000);
    expect(returned).toEqual(["words"]);
    at(binding);
    expect(claimFor(binding)).toBeNull();
    vi.advanceTimersByTime(10 * 60_000);
    expect(returned).toEqual(["words"]);
    expect(getHomeSendCover()).toBeNull();
  });

  it("goes back to Home when its project never becomes ready", () => {
    vi.advanceTimersByTime(5 * 60_000 + 5_000);
    expect(returned).toEqual(["words"]);
    expect(claimFor(binding)).toBeNull();
  });
});
