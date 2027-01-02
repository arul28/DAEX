import { useState } from "react";
import { Lightbulb, Trash } from "@phosphor-icons/react";
import { Link } from "react-router-dom";
import { verifyRunRoute } from "../../../shared/verify/verifyRoutes";
import { VERIFY_LIMITS, type VerifyMemoryRule } from "../../../shared/verify/verifyTypes";
import { formatAgo } from "../../lib/format";
import { deleteVerifyRule } from "./verifyActions";
import { Group, useDraft, type VerifySettingsProps } from "./VerifyRepoConfig";

export function VerifyMemorySettings({ summary, config, save, home }: VerifySettingsProps) {
  const field = useDraft(config.customInstructions, (customInstructions) => save({ customInstructions }));
  const [text, setText] = useState("");
  const [adding, setAdding] = useState(false);
  const add = async () => {
    const rule = text.trim();
    if (!rule || adding) return;
    setAdding(true);
    const added: VerifyMemoryRule = { id: `own-${crypto.randomUUID()}`, text: rule, createdAt: Date.now() };
    const saved = await save({ memoryRules: [...config.memoryRules, added] });
    setAdding(false);
    // The next rule may be half typed by now.
    if (saved) setText((now) => (now.trim() === rule ? "" : now));
  };
  const full = config.memoryRules.length >= VERIFY_LIMITS.memoryRules;
  return (
    <>
      <Group title="What to look for" hint="Every review reads this first.">
        <textarea className="kit-input vf-area" rows={6} aria-label="What to look for" maxLength={VERIFY_LIMITS.customInstructions} value={field.value} placeholder={"Money is stored in cents.\nCheck that every new route asks who is signed in."} onChange={(event) => field.onChange(event.target.value)} onBlur={field.onBlur} />
      </Group>
      <Group title="Intended behavior" hint="What it learned not to flag again.">
        {config.memoryRules.length ? (
          <ul className="kit-panel vf-rules">
            {[...config.memoryRules].sort((a, b) => b.createdAt - a.createdAt).map((rule) => (
              <Rule key={rule.id} rule={rule} repo={summary.repo} known={home.recentRuns.some((run) => run.id === rule.sourceRunId)} />
            ))}
          </ul>
        ) : <div className="kit-panel vf-rules-none"><Lightbulb size={20} weight="duotone" aria-hidden /><span>Press “Intended behavior” on a bug, and the rule shows here.</span></div>}
        <form className="vf-rule-add" onSubmit={(event) => { event.preventDefault(); void add(); }}>
          <input className="kit-input" value={text} maxLength={VERIFY_LIMITS.memoryRuleText} disabled={full} placeholder={full ? "No room for more rules" : "Add a rule yourself"} aria-label="Add a rule" onChange={(event) => setText(event.target.value)} />
          <button type="submit" className="kit-btn" disabled={!text.trim() || full || adding}>Add</button>
        </form>
      </Group>
    </>
  );
}

function Rule({ rule, repo, known }: { rule: VerifyMemoryRule; repo: string; known: boolean }) {
  const [busy, setBusy] = useState(false);
  const remove = async () => {
    setBusy(true);
    if (!await deleteVerifyRule(repo, rule.id)) setBusy(false);
  };
  return (
    <li>
      <div><p>{rule.text}</p><span>{formatAgo(rule.createdAt, Date.now())}{rule.sourceRunId && known ? <> · <Link to={verifyRunRoute(rule.sourceRunId)}>See the review</Link></> : null}</span></div>
      <button type="button" className="kit-icon-btn" aria-label={`Delete the rule: ${rule.text}`} title="Delete" disabled={busy} onClick={() => void remove()}><Trash size={13} aria-hidden /></button>
    </li>
  );
}
