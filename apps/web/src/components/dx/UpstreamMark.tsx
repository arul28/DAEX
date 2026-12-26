import { UPSTREAM_MARK_URL } from "../../../../desktop/src/shared/upstreamMark";

/** The Upstream mark, the same drawing as in the app. */
export function UpstreamMark({ className }: { className?: string }) {
  return <img src={UPSTREAM_MARK_URL} width={64} height={64} alt="" className={className} />;
}
