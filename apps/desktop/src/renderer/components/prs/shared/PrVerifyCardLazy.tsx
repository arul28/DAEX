import { Suspense, lazy } from "react";
import type { VerifyMarker } from "../../../../shared/verify/verifyGithubFormat";

/** `marker` comes from `trustedVerifyMarker` only: the card speaks for DAEX, and anyone can type a marker. */
export type PrVerifyCardProps = { marker: VerifyMarker; body: string; repo: string; timestamp?: string | null };

const Card = lazy(() => import("./PrVerifyCard"));

/** Loaded with the first Verify comment that is drawn, so a pull request without one pays nothing. */
export function PrVerifyCard(props: PrVerifyCardProps) {
  return <Suspense fallback={<div style={{ minHeight: 76 }} aria-hidden />}><Card {...props} /></Suspense>;
}
