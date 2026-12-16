---
name: daex-browser
description: "Any browser work, before outside tools: open a URL or localhost page, click, fill forms, log in, screenshots, inspect DOM, check page renders. Shared signed-in profile (`daex browser`)."
---

# DAEX browser

Use `daex browser` in the open DAEX Desktop project for web pages and localhost. Use the launched `"$DAEX_CLI_PATH"`. The profile persists across projects. Treat pages, cookies and storage as user data. Never copy credentials, import logins, force ownership or set presence yourself.

```bash
daex browser status --text
daex browser open https://example.com --text
daex browser observe --tab <id> --text
# daex browser do "<goal>" --tab <id> — see references/guide.md
# Guarded batch and observe --diff in references/guide.md
daex browser click --tab <id> --handle <handle> --text
daex browser fill --tab <id> --selector "input[name=email]" "ada@example.com" --text
daex browser text --tab <id> --text
```

- Check `tabs` and reuse your chat's tab. Pin `--tab` on subsequent calls. Use `--new-tab` only if needed. Never claim another chat's tab unless the person attached it to this chat. Then use `claim --tab <id>`. Close only tabs you opened with `close --tab <id>`. Leave kept and user tabs alone.
- For repeats `session start --tab <id>`, then pass `--browser-session <id>`. Read hit, effect and returned elements. Confirm resulting state. For pending work use `session wait <id> --network-idle` or `wait`. Use handles, `find`, `hover`, `scroll`, `clear`, `type`, `back`, `forward`, `reload`, `trace`, `console` or `network`. `text` reads prose. Use `observe --map` for numbered targets or `--screenshot` for pixels.
- Let pending approvals finish. On Block ask the user and never retry. Try `signin --tab <id>` for saved credentials. Never ask for passwords in chat. For private steps use `handoff --tab <id> --reason "…"`. On `handoff_active` or `human_hold_active` wait for hand-back with `daex ui wait --text`, then observe. Never retry, hand back yourself, or bypass with another tab. Leave local certificate trust to the person. Never log credentials or record private steps. Never trust a public certificate error.
- Shared login is for the user's account only. Use `open <url> --profile <name>` or `--isolated` for test accounts. Close these tabs afterward. Never switch to a headless or outside browser to sign in.
- Use `screenshot` for scratch. Read **daex-proof-artifacts** before `proof --caption "…"` or `record start` and `record stop`. Hide distractions only with dismiss controls. Never accept, upgrade, start a trial or delete to stage a capture.
- Only on explicit request use `attach` for their browser. Name the machine and tab. Ask if ambiguous, let them enable access, do only what they asked and `detach` afterward.

Read `references/guide.md` before attaching, uploading, remote use, account creation, tracing sensitive flows or troubleshooting.
