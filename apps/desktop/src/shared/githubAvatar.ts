/** GitHub's picture of an account at `px` pixels, or undefined for an account with none. */
export const githubAvatarAt = (url: string | null | undefined, px: number): string | undefined => (url ? `${url}${url.includes("?") ? "&" : "?"}s=${px}` : undefined);
