import { UPSTREAM_MARK_URL } from "../../../shared/upstreamMark";

/** Upstream's mark, where the other tabs have an icon. It is a picture, so it keeps its colours. */
export function UpstreamMark({ size = 16 }: { size?: number }) {
  return <img src={UPSTREAM_MARK_URL} width={size} height={size} alt="" draggable={false} className="shrink-0" />;
}
