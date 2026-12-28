/** Compatibility for chat auth failures. There is no account-wide pass to renew or revoke. */
export function noteClaudePassAuthFailure(_instanceId: string | null | undefined, _signal: string | null | undefined): boolean {
  return false;
}
