import type { ReactNode } from "react";
import { onAccountScopeChange } from "../../../state/accountScopedStorage";
import { cloudAccountGeneration } from "../../../state/cloudAccountStore";
import { openDialog } from "../../ui/dialog";

/** Share one pending sheet per account. A late save from a closed sheet
 * must neither answer nor close a newer account's sheet. */
export function freeModelsSheet<T>(key: string, render: (done: (answer: T | null) => void, generation: number) => ReactNode) {
  let asking: Promise<T | null> | null = null;
  return () => {
    if (asking) return asking;
    asking = new Promise<T | null>((resolve) => {
      const generation = cloudAccountGeneration();
      let finished = false;
      const finish = (answer: T | null) => {
        if (finished) return;
        finished = true;
        asking = null;
        unsubscribe();
        close();
        resolve(answer);
      };
      const unsubscribe = onAccountScopeChange(() => finish(null));
      const close = openDialog(() => render(finish, generation), { key });
    });
    return asking;
  };
}
