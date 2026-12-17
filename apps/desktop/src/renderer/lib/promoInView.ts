import { useEffect, useRef, type RefObject } from "react";
import type { CloudPromoUse } from "../../shared/adeCloud";
import { dismissToast } from "../components/app/toast/toastStore";

/**
 * Where an account's promo code stands is said once: a page that shows it in
 * view needs no toast. State is part of the key, so a page still showing
 * "waiting" never hides the news that the code paid.
 */
const inView = new Map<Element, string>();

export const promoToastId = (promo: CloudPromoUse): string => `promo:${promo.code}:${promo.state}`;

export function promoIsInView(promo: CloudPromoUse): boolean {
  return [...inView.values()].includes(promoToastId(promo));
}

/** Marks the element that says where `promo` stands (null: it says nothing). Coming into view closes the same toast. */
export function usePromoInView<T extends HTMLElement>(promo: CloudPromoUse | null): RefObject<T> {
  const ref = useRef<T>(null);
  const id = promo ? promoToastId(promo) : null;
  useEffect(() => {
    const element = ref.current;
    if (!element || !id) return;
    const observer = new IntersectionObserver((entries) => {
      if ((entries.at(-1)?.intersectionRatio ?? 0) >= 0.5) {
        inView.set(element, id);
        dismissToast(id);
      } else inView.delete(element);
    }, { threshold: 0.5 });
    observer.observe(element);
    return () => {
      observer.disconnect();
      inView.delete(element);
    };
  }, [id]);
  return ref;
}
