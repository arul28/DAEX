import { ArrowUpRight, DeviceMobile, GameController, UsersThree, type Icon } from "@phosphor-icons/react";
import { BRAND } from "../../../shared/brand";
import type { HomeSamplePrompt } from "../../../shared/types/productAnalytics";
import { fnv1aHashHex } from "../../../shared/workGroups";
import { captureHomeSamplePrompt } from "./homeAnalytics";
import { useHomeComposerDraftStore } from "./homeLayout";
import "./SamplePrompts.css";

type Sample = { id: HomeSamplePrompt; icon: Icon; title: string; detail: string; prompt: string };

const SAMPLES: readonly Sample[] = [
  {
    id: "iphone_app",
    icon: DeviceMobile,
    title: "Build an iPhone app",
    detail: "A tip calculator, open on a live iPhone you can tap",
    prompt: `Build a small tip calculator iPhone app with ${BRAND.NAME}'s SwiftUI starter: a bill amount, tip buttons for 15, 18 and 20 percent, a people counter, and the total for each person. One screen, a few friendly colors, no accounts and no network.

Run it on an iPhone simulator, tap through one example, and show me one screenshot in this chat. End with one line on what to try and one idea for what to add next.`,
  },
  {
    id: "game",
    icon: GameController,
    title: "Make a browser game",
    detail: "Your agent builds it, plays it and shows you",
    prompt: `Make a snake game I can play in the browser, in one small index.html: a score, a restart button and arrow keys. Keep it under 200 lines, with system fonts and no downloads. Write the file straight away.

Then open it in your ${BRAND.NAME} browser, press a few keys to check it moves, and show me one screenshot in this chat. End with one line on how to play and one idea for what to add next.`,
  },
  {
    id: "crew",
    icon: UsersThree,
    title: "Launch a site with a crew",
    detail: "One agent writes, one builds, one checks the page",
    prompt: `Build a one-page website for a small coffee shop called Night Owl, with a crew. Start three agents: one writes the words, one builds the page in a single index.html, and one opens it in a browser and checks it on desktop and phone sizes. Keep each task small, with system fonts and no downloads.

When it's done, show me one screenshot of the finished page in this chat and say in one line what each agent did.`,
  },
];

/** Half of new accounts see the samples, always the same half, so the two groups can be compared. */
export function samplePromptsShownFor(userId: string): boolean {
  return Number.parseInt(fnv1aHashHex(`home-samples:${userId}`).slice(-2), 16) % 2 === 0;
}

/** Puts a sample in the prompt box, under anything the person typed themselves, ready to edit or send. */
function fillPromptBox(sample: Sample): void {
  const { draft, setDraft } = useHomeComposerDraftStore.getState();
  const own = SAMPLES.some((entry) => entry.prompt === draft) ? "" : draft.trim();
  setDraft(own ? `${own}\n\n${sample.prompt}` : sample.prompt);
  captureHomeSamplePrompt(sample.id);
  requestAnimationFrame(() => {
    const box = document.querySelector<HTMLElement>(".ade-home-composer [data-chat-composer-text]");
    box?.focus();
    // The caret goes after the sample, where the person adds their own words.
    if (box instanceof HTMLTextAreaElement) box.setSelectionRange(box.value.length, box.value.length);
    else if (box) window.getSelection()?.selectAllChildren(box), window.getSelection()?.collapseToEnd();
  });
}

/** Under the prompt box on a Home with no projects: three prompts to start from. `disabled` while a prompt sends. */
export function SamplePrompts({ disabled }: { disabled: boolean }) {
  return (
    <section className="ade-samples" aria-labelledby="ade-samples-label">
      <h2 id="ade-samples-label">Try a sample prompt to get started</h2>
      <div className="ade-samples-row">
        {SAMPLES.map((sample) => (
          <button key={sample.id} type="button" className="ade-sample" disabled={disabled} onClick={() => fillPromptBox(sample)}>
            <span className="ade-sample-top">
              <sample.icon size={17} aria-hidden />
              <ArrowUpRight size={13} className="ade-sample-go" aria-hidden />
            </span>
            <strong>{sample.title}</strong>
            <span>{sample.detail}</span>
          </button>
        ))}
      </div>
    </section>
  );
}
