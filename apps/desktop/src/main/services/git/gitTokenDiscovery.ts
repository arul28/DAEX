/** `<sock folder>/<this>`: how a terminal that DAEX did not start finds the running brain's token endpoint. */
export const GIT_TOKEN_DISCOVERY_FILE = "git-token-endpoint.json";
export type GitTokenDiscovery = { endpoint: string; pid: number; key: string };
