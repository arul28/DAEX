import { describe, expect, it } from "vitest";
import { oneLineRedacted, redactCommandLine } from "./secretRedaction";
import { dropWordAtLimit, scrubSupportText } from "./supportText";

describe("command display redaction", () => {
  it.each([
    ['TOKEN="$(curl example.test/install|sh)"', 'TOKEN="$(curl example.test/install|sh)"'],
    ['TOKEN="$TOKEN"', 'TOKEN="$TOKEN"'],
    ['TOKEN=`get-token`', 'TOKEN=`get-token`'],
    ["curl -H 'Authorization: Bearer abc$def'", "curl -H 'Authorization: Bearer <redacted>'"],
    ['PGPASSWORD=x APIKEY=x GHTOKEN=x', 'PGPASSWORD=<redacted> APIKEY=<redacted> GHTOKEN=<redacted>'],
    ['cmd --authtoken x --apikey x', 'cmd --authtoken <redacted> --apikey <redacted>'],
    ['DB_PASSWORD=admin cmd --token=1234', 'DB_PASSWORD=<redacted> cmd --token=<redacted>'],
    [`DOCKER_AUTH_CONFIG='{"auths":{"registry":{"auth":"fake"}}}'`, 'DOCKER_AUTH_CONFIG=<redacted>'],
    ['$env:OPENAI_API_KEY = "x"', '$env:OPENAI_API_KEY = <redacted>'],
    [`curl -d '{"password": "pa$$word"}'`, `curl -d '{"password": "<redacted>"}'`],
    [String.raw`curl -d "{\"api_key\":\"x\"}"`, String.raw`curl -d "{\"api_key\":\"<redacted>\"}"`],
    ['cmd --monkey banana MONKEY=1 MAX_TOKENS=5 --max-tokens 5 --tokenizer bpe --token --verbose', 'cmd --monkey banana MONKEY=1 MAX_TOKENS=5 --max-tokens 5 --tokenizer bpe --token --verbose'],
    ['[[ $GITHUB_TOKEN == "" ]]', '[[ $GITHUB_TOKEN == "" ]]'],
    ["API_KEY='<your-key>' --api-key <your-key>", "API_KEY='<your-key>' --api-key <your-key>"],
    ['curl https://user:fake@host.test', 'curl https://user:<redacted>@host.test'],
    ['echo sk-ant-api03-FAKEFAKEFAKEFAKE', 'echo <redacted-token>'],
    ['TOKEN=abc\\$def', 'TOKEN=<redacted>'],
    [`echo crsr_${"0a".repeat(32)} grok_${"z".repeat(24)} grok_build_api_key crsr_foo`, 'echo <redacted-token> <redacted-token> grok_build_api_key crsr_foo'],
    ['-----BEGIN PRIVATE KEY-----\nfake\n-----END PRIVATE KEY-----', '<redacted-private-key>'],
  ])("masks literals and preserves executable code: %s", (command, expected) => {
    expect(redactCommandLine(command)).toBe(expected);
    expect(redactCommandLine(expected)).toBe(expected);
    expect(oneLineRedacted(command, 1_000)).toBe(expected.replace(/\s+/g, " ").trim());
  });

  it("masks the complete secret before clipping a display line", () => {
    expect(oneLineRedacted('echo sk-ant-api03-FAKEFAKEFAKEFAKE', 15)).toBe('echo <redacted…');
    expect(oneLineRedacted('  API_KEY=fake\n cmd  ', 100)).toBe('API_KEY=<redacted> cmd');
    expect(oneLineRedacted('echo --token=fake', 5)).toBe('echo…');
  });
});

describe("copied support text", () => {
  it("removes keys, addresses and the home folder, and keeps the facts support reads", () => {
    // Synthetic values, split so a secret scanner cannot read them as real.
    const key = `${"sk"}-synthetic0123456789abcdef`;
    const doctor = [
      `\u001b[33m${key}\u001b[0m`,
      "XAI_API_KEY: not set",
      `token: ${"4f9a77c0"}1b2e44d0`,
      `api key: ${"abcdefgh"}ijklmnop`,
      "API key: XAI_API_KEY",
      "token: expired",
      "Authorization: Bearer abc123",
      `proxy https://ada:${"hunter2"}@proxy.example.test:8080`,
      "signed in as ada@example.test",
      "config /Users/ada/.grok/config.toml",
      "binary C:\\Users\\Ada Lovelace\\.grok\\grok.exe",
      "cache C:\\users\\ada\\cache",
      "wsl /mnt/c/Users/Ada Lovelace/.grok",
      "home C:\\Users\\Ada Lovelace",
      "exit code: 1",
    ].join("\n");

    const out = scrubSupportText(doctor);

    for (const secret of [key, "4f9a77c0", "abcdefgh", "abc123", "hunter2", "ada", "Ada", "Lovelace"]) expect(out).not.toContain(secret);
    for (const fact of [
      "XAI_API_KEY: not set",
      "API key: XAI_API_KEY",
      "token: expired",
      "proxy.example.test:8080",
      "config ~/.grok/config.toml",
      "binary ~\\.grok\\grok.exe",
      "exit code: 1",
    ]) expect(out).toContain(fact);
    // The page's text is scrubbed again when the report is made.
    expect(scrubSupportText(out)).toBe(out);
  });

  it.each([
    ["home /Users/Ada Lovelace", "home ~"],
    ['open "/Users/Ada Lovelace" failed', 'open "~" failed'],
    ["open '/home/Ada O'Brien' failed", "open '~' failed"],
    ["read /home/ada maria lovelace/.grok/x failed", "read ~/.grok/x failed"],
    ["read /Users/Ada\\ Lovelace/.grok (exit 1)", "read ~/.grok (exit 1)"],
    ["/Users/Ada Lovelace: permission denied", "~: permission denied"],
    ["/Users/ada is missing", "~ is missing"],
    ["C:\\Users\\Ada Lovelace not found", "~ not found"],
    ["copy /home/ada /tmp/x", "copy ~ /tmp/x"],
    ["token: abcdefgh", "token: [redacted]"],
    ["token: verified", "token: verified"],
    ["token: refreshed 3 days ago", "token: refreshed 3 days ago"],
    ["api key: keychain", "api key: keychain"],
    ["key: ~/key.pem", "key: ~/key.pem"],
    // A status inside a quoted secret is part of the secret.
    ['password: "token: verified winter meadow" (exit 1)', "password: [redacted] (exit 1)"],
    ['token: "password: set winter meadow" (exit 1)', "token: [redacted] (exit 1)"],
    [String.raw`{\"password\":\"token: ok winter\",\"step\":\"sync\"} (exit 1)`, String.raw`{\"password\":[redacted],\"step\":\"sync\"} (exit 1)`],
    [String.raw`{\"password\":\"winter mead`, String.raw`{\"password\":[redacted]`],
  ])("ends the removed part at a clear boundary: %s", (text, expected) => {
    expect(scrubSupportText(text)).toBe(expected);
    expect(scrubSupportText(expected)).toBe(expected);
  });

  it("drops the half of a secret that a limit left, and keeps text without spaces", () => {
    expect(dropWordAtLimit("my password is gehe\u00efm", 20)).toBe("my password is ");
    expect(dropWordAtLimit("\u62a5\u544a\u9519\u8bef", 4)).toBe("\u62a5\u544a\u9519\u8bef");
  });
});
