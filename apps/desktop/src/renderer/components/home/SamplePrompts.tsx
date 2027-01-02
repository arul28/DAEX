import { ArrowUp, DeviceMobile, GameController, Sparkle, UsersThree, type Icon } from "@phosphor-icons/react";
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
    detail: "One agent writes, one builds, one shows you the page",
    prompt: `Build a small one-page website for a coffee shop called Night Owl, with a crew of three agents. Start two at the same time: one writes the words (under 80 words), and one builds the page in a single index.html, under 90 lines, with system fonts, no images and no downloads. Then the third puts the words in, opens the page in a browser once, and takes a screenshot. Each agent does its one job and stops: no extra polish, no second pass.

Show me that screenshot in this chat and say in one line what each agent did. End with one idea for what to add next.`,
  },
];

/** Half of new accounts see the samples, always the same half, so the two groups can be compared. */
export function samplePromptsShownFor(userId: string): boolean {
  return Number.parseInt(fnv1aHashHex(`home-samples:${userId}`).slice(-2), 16) % 2 === 0;
}

/** Puts a sample in the prompt box, under anything the person typed themselves, ready to edit or send. */
function fillPromptBox(sample: Sample): void {
  const { draft, setDraft } = useHomeComposerDraftStore.getState();
  const trimmed = draft.trim();
  let own = trimmed;
  for (const entry of SAMPLES) {
    if (trimmed === entry.prompt) {
      own = "";
      break;
    }
    const suffix = `\n\n${entry.prompt}`;
    if (trimmed.endsWith(suffix)) {
      own = trimmed.slice(0, -suffix.length).trim();
      break;
    }
  }
  setDraft(own ? `${own}\n\n${sample.prompt}` : sample.prompt);
  captureHomeSamplePrompt(sample.id);
  requestAnimationFrame(() => {
    const box = document.querySelector<HTMLElement>(".ade-home-composer [data-chat-composer-text], .ade-home-first-draft");
    box?.focus();
    // The caret goes after the sample, where the person adds their own words.
    if (box instanceof HTMLTextAreaElement) {
      box.setSelectionRange(box.value.length, box.value.length);
      box.scrollTop = box.scrollHeight;
    } else if (box) {
      const selection = window.getSelection();
      selection?.selectAllChildren(box);
      selection?.collapseToEnd();
    }
  });
}

/** Under the prompt box on a Home with no projects: three prompts to start from. `disabled` while a prompt sends. */
export function SamplePrompts({ disabled }: { disabled: boolean }) {
  return (
    <section className="ade-samples" aria-labelledby="ade-samples-label">
      <h2 id="ade-samples-label"><Sparkle size={14} weight="fill" aria-hidden /> Try a sample prompt to get started</h2>
      <div className="ade-samples-row">
        {SAMPLES.map((sample) => (
          <button key={sample.id} type="button" className="ade-sample" data-sample={sample.id} disabled={disabled} onClick={() => fillPromptBox(sample)}>
            <span className="ade-sample-top">
              <span className="ade-sample-icon"><sample.icon size={18} weight="duotone" aria-hidden /></span>
              <span className="ade-sample-use">Use prompt <ArrowUp size={11} weight="bold" aria-hidden /></span>
            </span>
            <strong>{sample.title}</strong>
            <span>{sample.detail}</span>
          </button>
        ))}
      </div>
    </section>
  );
}
