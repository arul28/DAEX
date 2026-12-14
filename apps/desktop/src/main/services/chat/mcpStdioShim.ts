import { existsSync } from "node:fs";
import { isEmbeddedAdeRuntime } from "../shared/processExecution";
import type { BridgeConfig } from "./sharedMcpBridge";

// This exact source also ships as mcp-stdio-shim.cjs. Inline it when launching
// from Node/Electron so a signed layer never executes a writable sibling file.
// No credentials on argv, no package resolution, no provider-controlled host.
export const nodeMcpShim = String.raw`
const http = require("node:http");
const { ADE_MCP_PORT: port, ADE_MCP_PATH: path, ADE_MCP_AUTH: authorization } = process.env;
const request = http.request({
  host: "127.0.0.1", port: Number(port), path, agent: false,
  headers: { Connection: "Upgrade", Upgrade: "daex-mcp", Authorization: authorization }
});
const fail = () => process.exit(1);
request.on("error", fail).on("response", fail).on("upgrade", (res, socket, head) => {
  if (res.statusCode !== 101) fail();
  socket.on("error", fail).on("close", () => process.stdin.destroy());
  process.stdout.on("error", fail);
  if (head.length) process.stdout.write(head);
  process.stdin.pipe(socket).pipe(process.stdout);
}).end();
`;

// macOS Node 24 maps over 40 MiB before loading the first module. The system
// interpreter can relay the same byte stream with only core socket primitives.
// Taint mode ignores PERL5OPT/PERL5LIB inherited from the provider.
const macMcpShim = String.raw`
use Socket;
binmode(STDIN, ":raw") or die;
binmode(STDOUT, ":raw") or die;
my ($port) = $ENV{ADE_MCP_PORT} =~ /\A([0-9]{1,5})\z/ or die;
my ($path) = $ENV{ADE_MCP_PATH} =~ m{\A(/mcp/[a-f0-9]{32})\z} or die;
my ($auth) = $ENV{ADE_MCP_AUTH} =~ /\A(Bearer [A-Za-z0-9_-]{43})\z/ or die;
socket(my $s, AF_INET, SOCK_STREAM, 0) or die;
binmode($s, ":raw") or die;
connect($s, sockaddr_in($port, inet_aton("127.0.0.1"))) or die;
sub send_all {
  my ($fh, $buf) = @_;
  while (length $buf) {
    my $n = syswrite($fh, $buf) or die;
    substr($buf, 0, $n, "");
  }
}
send_all($s, "GET $path HTTP/1.1\r\nHost: 127.0.0.1:$port\r\nConnection: Upgrade\r\nUpgrade: daex-mcp\r\nAuthorization: $auth\r\n\r\n");
my $header = "";
until ($header =~ /\r\n\r\n\z/) {
  die if length($header) > 4096;
  sysread($s, $header, 1, length($header)) or die;
}
die unless $header =~ m{^HTTP/1.1 101 };
my $mask = "";
vec($mask, 0, 1) = vec($mask, fileno($s), 1) = 1;
while (select(my $ready = $mask, undef, undef, undef) > 0) {
  if (vec($ready, fileno($s), 1)) {
    sysread($s, my $data, 65536) or last;
    send_all(*STDOUT, $data);
  }
  if (vec($ready, 0, 1)) {
    if (sysread(STDIN, my $data, 65536)) { send_all($s, $data) }
    else { shutdown($s, 1); vec($mask, 0, 1) = 0 }
  }
}
`;

export function mcpShimLaunch(config: BridgeConfig) {
  const url = new URL(config.url);
  const env: Record<string, string> = {
    ADE_MCP_PORT: url.port,
    ADE_MCP_PATH: url.pathname,
    ADE_MCP_AUTH: config.headers.Authorization,
  };
  if (process.platform === "darwin" && existsSync("/usr/bin/perl")) {
    // PERLIO and PERL_UNICODE can alter sysread/syswrite even in taint mode.
    env.PERLIO = "unix";
    env.PERL_UNICODE = "0";
    return { command: "/usr/bin/perl", args: ["-T", "-C0", "-e", macMcpShim], env };
  }
  if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = "1";
  return {
    command: process.execPath,
    args: isEmbeddedAdeRuntime() ? ["--daex-mcp-stdio-shim"] : ["-e", nodeMcpShim],
    env,
  };
}
