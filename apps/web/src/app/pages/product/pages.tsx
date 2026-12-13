import type { ComponentType } from "react";
import { BRAND } from "../../../../../desktop/src/shared/brand";
import { CloudPage } from "./CloudPage";
import { DesktopPage } from "./DesktopPage";
import { IosAppsPage } from "./IosAppsPage";
import { ModelsPage } from "./ModelsPage";
import { PrsPage } from "./PrsPage";
import { ScoutsPage } from "./ScoutsPage";
import { TestingPage } from "./TestingPage";
import { WebPage } from "./WebPage";

export type ProductRoute = { path: string; title: string; description: string; Page: ComponentType };

/** Every product page: its address, the title and description the prerender writes, and the page. Each page lives in its own file here. */
export const PRODUCT_ROUTES: ProductRoute[] = [
  { path: "/cloud", title: `${BRAND.CLOUD_NAME}: cloud computers for your agents`, description: "Linux and macOS computers in DAEX Cloud. Your agents keep working when your laptop is closed. Free to start.", Page: CloudPage },
  { path: "/ios-apps", title: "Build and ship iOS apps without a Mac", description: "Xcode runs on a DAEX Cloud Mac: build, test on a live simulator and ship to TestFlight from Windows, Linux or a browser.", Page: IosAppsPage },
  { path: "/scouts", title: BRAND.BOTS_NAME, description: "Scouts are always-on agents with their own computer, your apps, a memory and a schedule. Free on DAEX Cloud.", Page: ScoutsPage },
  { path: "/models", title: `Agents and models in ${BRAND.NAME}`, description: "Claude Code, Codex, Cursor and 10 more agents, with 200+ model providers and free models that need no key.", Page: ModelsPage },
  { path: "/prs", title: "From chat to merged PR", description: "Branches, checks, reviews, merges and automations in DAEX, with agents that fix what fails.", Page: PrsPage },
  { path: "/testing", title: "Let agents test your app", description: "Agents use real browsers, simulators and screens, sign in for you and bring back proof.", Page: TestingPage },
  { path: "/desktop", title: `${BRAND.NAME} for Mac, Windows and Linux`, description: "One app for every coding agent, on every computer you own. Free on your own computers.", Page: DesktopPage },
  { path: "/web", title: `${BRAND.NAME} in any browser`, description: "Every chat, computer and pull request in a browser tab. Nothing to install.", Page: WebPage },
];
