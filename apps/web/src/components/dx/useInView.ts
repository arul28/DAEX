import { useEffect, useRef, useState } from "react";

/** True once (or while, with `live`) the element is on screen. */
export function useInView<T extends Element>({ threshold = 0.2, live = false, margin = "0px" }: { threshold?: number; live?: boolean; margin?: string } = {}) {
  const ref = useRef<T>(null);
  const [inView, setInView] = useState(false);
  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    if (typeof IntersectionObserver === "undefined") {
      setInView(true);
      return;
    }
    const io = new IntersectionObserver(
      ([entry]) => {
        const hit = Boolean(entry?.isIntersecting);
        if (hit && !live) io.disconnect();
        setInView((was) => (live ? hit : was || hit));
      },
      { threshold, rootMargin: margin },
    );
    io.observe(node);
    return () => io.disconnect();
  }, [threshold, live, margin]);
  return { ref, inView };
}
