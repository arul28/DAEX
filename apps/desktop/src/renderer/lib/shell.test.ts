import { describe, expect, it } from "vitest";
import { quotePrintedWord } from "../../shared/shell";
import { commandArrayToLine, commandArrayToWindowsShellLine, parseCommandLine, quoteShellArg } from "./shell";

describe("shell helpers", () => {
  it("quotes args with spaces when formatting a command line", () => {
    expect(quoteShellArg("web app", { platform: "linux" })).toBe('"web app"');
    expect(commandArrayToLine(["pnpm", "--filter", "web app", "dev"], { platform: "linux" })).toBe('pnpm --filter "web app" dev');
  });

  it("quotes a word zsh would expand at its start", () => {
    // zsh replaces a bare `=ls` with /bin/ls, and stops the line when no such program exists.
    const argv = ["=ls", "~root", "--name=x", "a=~b"];
    const line = commandArrayToLine(argv, { platform: "darwin" });
    expect(line).toBe('"=ls" "~root" --name=x "a=~b"');
    expect(parseCommandLine(line, { platform: "darwin" })).toEqual(argv);
  });

  it("parses quoted args back into argv", () => {
    expect(parseCommandLine('pnpm --filter "web app" dev', { platform: "linux" })).toEqual(["pnpm", "--filter", "web app", "dev"]);
  });

  it("preserves empty quoted POSIX arguments", () => {
    expect(parseCommandLine('node "" " " \'\' tail', { platform: "linux" })).toEqual(["node", "", " ", "", "tail"]);
    expect(parseCommandLine(commandArrayToLine(["node", "", "tail"], { platform: "linux" }), { platform: "linux" })).toEqual(["node", "", "tail"]);
  });

  it("round-trips escaped quotes inside a quoted argument", () => {
    const argv = parseCommandLine('node -e "console.log(\\"hello world\\")"', { platform: "linux" });
    expect(argv).toEqual(["node", "-e", 'console.log("hello world")']);
    expect(parseCommandLine(commandArrayToLine(argv, { platform: "linux" }), { platform: "linux" })).toEqual(argv);
  });

  it("preserves Windows executable paths with backslashes", () => {
    expect(parseCommandLine("C:\\Tools\\node.exe --version", { platform: "win32" })).toEqual([
      "C:\\Tools\\node.exe",
      "--version",
    ]);
  });

  it("parses quoted Windows paths with spaces", () => {
    expect(parseCommandLine('"C:\\Program Files\\nodejs\\node.exe" "C:\\repo path\\script.js"', { platform: "win32" })).toEqual([
      "C:\\Program Files\\nodejs\\node.exe",
      "C:\\repo path\\script.js",
    ]);
  });

  it("preserves empty quoted Windows arguments", () => {
    expect(parseCommandLine('node.exe "" " " "" tail', { platform: "win32" })).toEqual(["node.exe", "", " ", "", "tail"]);
    expect(parseCommandLine(commandArrayToLine(["node.exe", "", "tail"], { platform: "win32" }), { platform: "win32" })).toEqual([
      "node.exe",
      "",
      "tail",
    ]);
  });

  it("round-trips Windows cmd and PowerShell commands", () => {
    const cmd = ["cmd.exe", "/c", "npm run test"];
    const powershell = ["powershell.exe", "-NoProfile", "-Command", 'Write-Output "ok"'];

    expect(parseCommandLine(commandArrayToLine(cmd, { platform: "win32" }), { platform: "win32" })).toEqual(cmd);
    expect(parseCommandLine(commandArrayToLine(powershell, { platform: "win32" }), { platform: "win32" })).toEqual(powershell);
  });

  it("round-trips Windows arguments that end with a backslash", () => {
    const argv = ["node.exe", "C:\\repo path\\nested\\"];
    const line = commandArrayToLine(argv, { platform: "win32" });

    expect(line).toBe('node.exe "C:\\repo path\\nested\\\\"');
    expect(parseCommandLine(line, { platform: "win32" })).toEqual(argv);
  });

  it("round-trips Windows arguments with backslashes before quotes", () => {
    const argv = ["node.exe", 'C:\\repo path\\"quoted"'];
    const line = commandArrayToLine(argv, { platform: "win32" });

    expect(line).toBe('node.exe "C:\\repo path\\\\\"\"quoted\"\""');
    expect(parseCommandLine(line, { platform: "win32" })).toEqual(argv);
  });

  it("parses Windows doubled quotes without treating backslashes as escapes", () => {
    expect(parseCommandLine('"ab""c" "C:\\repo path\\\\" d', { platform: "win32" })).toEqual([
      'ab"c',
      "C:\\repo path\\",
      "d",
    ]);
  });

  it.each([
    ["echo prints its words", ["echo", "-n", "--flag", "-Level:3"], 'echo "-n" "--flag" "-Level:3"'],
    ["an output command has no case", ["Write", "-v", "$(calc)"], 'Write "-v" "`$(calc)"'],
    ["Write-Output prints a word that starts a parameter name", ["Write-Output", "-v", "-NoEnumerate:$true"], 'Write-Output "-v" -NoEnumerate:$true'],
    ["a cmdlet gets its switches", ["Remove-Item", "-Force", "-Confirm:$false", "-WhatIf:$True", "-Level:3"], "Remove-Item -Force -Confirm:$false -WhatIf:$True -Level:3"],
    ["a script gets its switches", ["C:\\my tools\\x.ps1", "-Dry_Run", "-Confirm:$false"], '& "C:\\my tools\\x.ps1" -Dry_Run -Confirm:$false'],
    ["an alias of a cmdlet gets its switches", ["rm", "-Recurse", "-Confirm:$false", "-ErrorAction:Stop", "dist"], 'rm -Recurse -Confirm:$false -ErrorAction:Stop "dist"'],
    ["a cmdlet has no case", ["remove-item", "-confirm:$false"], "remove-item -confirm:$false"],
    ["a cmdlet of another module gets its switches", ["remove-vm", "-confirm:$false"], "remove-vm -confirm:$false"],
    ["a cmdlet without capitals gets its text as typed", ["set-content", "a.txt", 'say "hi there"', "", "$(calc)"], 'set-content "a.txt" "say `"hi there`"" "" "`$(calc)"'],
    ["an alias of 5.1 gets its text as typed", ["sc", "a.txt", 'say "hi"'], 'sc "a.txt" "say `"hi`""'],
    ["an alias gets its text as typed", ["sls", "-SimpleMatch", '"a b"', "C:\\my logs\\"], 'sls -SimpleMatch "`"a b`"" "C:\\my logs\\"'],
    ["a program gets the value as typed", ["docker-compose", "-Confirm:$false"], 'docker-compose "-Confirm:`$false"'],
    ["a switch value runs nothing", ["Remove-Item", "-Confirm:$(calc)", "-Confirm:$false;calc", "-Confirm:$env:X", "-Force\ncalc"], 'Remove-Item "-Confirm:`$(calc)" "-Confirm:`$false;calc" "-Confirm:`$env:X" "-Force`ncalc"'],
  ])("renders a PowerShell line: %s", (_case, argv, line) => {
    for (const shellPath of ["powershell.exe", "pwsh.exe"]) {
      expect(commandArrayToWindowsShellLine(argv, { kind: "powershell", shellPath }), shellPath).toBe(line);
    }
  });

  it("reads sc as a program on PowerShell 7", () => {
    expect(commandArrayToWindowsShellLine(["sc", "-Force:$false"], { kind: "powershell", shellPath: "pwsh.exe" })).toBe('sc "-Force:`$false"');
  });

  it.each(["docker-compose", "test-storybook"])("escapes the quotes of the program %s for Windows PowerShell 5.1", (program) => {
    const line = (...argv: string[]) => commandArrayToWindowsShellLine(argv, { kind: "powershell", shellPath: "powershell.exe" });
    expect(line(program, 'say "hi there" now', "")).toBe(program + ' "say \\`"hi there\\`" now" \'""\'');
    expect(line(program, 'x="c d"')).toMatch(/; [a-z-]+ --% %ADE_NATIVE_ARGS%$/);
  });

  // cmd.exe and PowerShell act on these with no space near them, and the command is pasted at one of the two.
  it.each(["C:\\Dev\\r&d\\app", "a|b", "a(b)", "a;b", "a,b", "--name=x", "=foo", "@app", "100%", "it's", "C:\\my app\\", "-foo.bar", "-foo:"])(
    "quotes %s in a printed Windows command",
    (word) => {
      const printed = quotePrintedWord(word, "win32");
      expect(printed).toMatch(/^".*"$/);
      expect(parseCommandLine(printed, { platform: "win32" })).toEqual([word]);
      for (const plain of ["--project-root", "C:\\Users\\RUNNER~1\\app", "C:/dev/app@2", "D:\\Développement"]) {
        expect(quotePrintedWord(plain, "win32")).toBe(plain);
      }
    },
  );

  // Pasted at either Windows shell, or at an interactive bash or zsh, the word stays one word and runs nothing.
  it.each([
    ["win32", "a $(calc) $env:X", '"a `$(calc) `$env:X"'],
    ["win32", "a`b", '"a``b"'],
    ["win32", "x” ; calc ; “y", '"x`” ; calc ; `“y"'],
    // No spelling of a double quote is one word everywhere: a doubled one splits in PowerShell 5.1, and any other runs calc in cmd.exe.
    ["win32", 'a"&calc $x', `"a'&calc \`$x"`],
    ["win32", 'a " --project-root evil', `"a ' --project-root evil"`],
    ["win32", "a\r\ncalc", '"a  calc"'],
    // PowerShell can drop an empty word, and the next flag becomes the value.
    ["win32", "", '" "'],
    ["win32", "--", '"--"'],
    ["darwin", "/apps/hey!1", "'/apps/hey!1'"],
    ["linux", "it's $x!", "'it'\\''s $x!'"],
    ["linux", "a\n!b", "$'a\\n\\x21b'"],
    // A terminal acts on Ctrl+C or Escape inside quotes too.
    ["linux", "a\x03'\x1b[2J\x85", "$'a\\x03\\'\\x1b[2J\\xc2\\x85'"],
    ["linux", "/apps/x", "/apps/x"],
  ] as const)("prints for %s the word %j", (platform, word, printed) => {
    expect(quotePrintedWord(word, platform)).toBe(printed);
  });

  it("uses ANSI-C $'...' quoting for posix args with embedded newlines", () => {
    // Plain double-quotes would preserve the \n literally, but when the
    // resulting startupCommand is written into an interactive PTY shell the
    // terminal's line discipline fires on every \n, dropping PS2 continuation
    // prompts into the command stream. $'...' keeps the line single-line on
    // the wire and lets the shell decode the escapes.
    expect(quoteShellArg("hello\nworld", { platform: "linux" })).toBe("$'hello\\nworld'");
    expect(quoteShellArg("ADE guidance.\n\nUse `ade`.", { platform: "linux" })).toBe(
      "$'ADE guidance.\\n\\nUse `ade`.'",
    );
    // Single quotes inside the arg must be backslash-escaped for ANSI-C form.
    expect(quoteShellArg("it's\nfine", { platform: "linux" })).toBe("$'it\\'s\\nfine'");
  });
});
