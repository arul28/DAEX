# The new-chat page (project page)

The Work tab's new-chat page for one project. **Focus**, the default, is the
plain page: the Chat | CLI | CTO switch and the prompt box, at no extra cost (no
widget code, no data). **Widgets** puts a grid of project widgets on the page,
with the prompt box at the top or the bottom. The layout is saved per machine
and per project in this computer's `localStorage`
(`ade.projectDashboard.v1::<machine>::<project>`), never synced.

The design comes from #2913's project home; the issue merge across Linear,
GitHub and Jira (`mergeProjectHomeIssues`) is that PR's.

## Layout and editing

- **Page settings** (pictures, not rows): layout (Focus, prompt on top, prompt at
  the bottom), where the Chat | CLI | CTO switch sits (with the prompt box, top
  of the page, hidden), the project name and logo (off by default; the logo is
  the project tab's, `useProjectLogo`), an accent color and a calm wallpaper.
- **Grid**: the Home page's engine (`components/home/homeGridPack.ts`): even
  rows, cards that fill their cells, lists that show only the rows that fit
  plus "N more", widgets with no room behind a "N hidden" note. A fill pass
  (`projectDashboardPack.ts`) grows the card beside any empty cell, so the page
  never has a gap.
- **Edit mode**, like a phone home screen: drag a card to move it, the minus
  removes it, "Size" opens Small / Medium / Large with a picture; arrow keys
  move a focused card. Ways in: the hover button, the page's right-click menu
  ("Edit page"), the command palette ("Edit the new chat page") and
  Settings › Appearance › New chat page ("Customize widgets", which also sets
  the layout with pictures).
- In the widgets layouts the composer sits in the page's flow:
  `WorkStartSurface inline` → `AgentChatPane inlineDraftLayout` (no logo,
  usage strip or import hint, sized to its content).

## Data (`projectDashboardData.ts`)

All real data for the open project; no demo data.

- **In memory, no reads:** lanes and chats (the Work tab's lists and other
  machines' copies in the cross-machine union) and the account's Activity
  stream (feed, review requests).
- **Page-level reads**, only when a widget on the page needs them
  (`dataDomains` in the catalog): pull requests (Home's `usePullRequests`) and
  this project's usage (`usage.getAdeStats` with `scope: "project"` and the
  project's pin).
- **Widget reads** (`usePinnedActiveRead`): CI runs on the default branch
  (`prs.getBranchRuns`), dev servers and booted simulators, proof artifacts.
  Each reads only while the page is in view, at most every 30 s (and on window
  focus), drops late answers after a project or account switch, and reports
  only its first unexpected failure (an away machine or an older DAEX is
  expected and shows a short line instead). The card, its full view and its
  Add widget preview share one answer and one request in flight; a preview of
  a widget that is not on the page reads once.
- Scouts come from the scouts store; machine load from `useMachineStatsMap`.

Performance rules: Focus loads nothing; the data lives in its own scope
(`ProjectDashboardDataScope`), so a data update never re-renders the prompt
box; while a chat covers the page the in-memory lists are held where they
were; a page for another project tab reads its own saved layout and never
loads another project's widgets; row order uses stable keys so lists do not
jump while a chat prints.

## `prs.getBranchRuns`

The latest workflow runs on a branch of the project's repository
(`GET /repos/:owner/:repo/actions/runs?branch=…`, up to 100), for the CI card.
With no branch it reads the repository's default branch on GitHub (kept ten
minutes), since a remote project's copy does not know it.
Main keeps each answer (also a failed one) a minute and clears it with the
GitHub snapshot cache (a sign-in change, a refresh); a read that started before
that clear does not refill it. It never throws: no repository or a failed read
comes back as `unavailableReason`. Wired like the other PR reads: IPC, preload
(`callPrReadRuntimeActionOr`, so a remote project asks its own machine), the
runtime action allowlist (a read), the remote command for paired clients
(`readBranchRunsArgs` validates the payload) and the web client adapter. The
CI card groups runs by commit, since a repository can start several workflows
per push.

## Source file map

| File | Owns |
|---|---|
| `renderer/components/projectDashboard/ProjectDashboardSurface.tsx` | The page: Focus path, layouts, header, edit mode, gallery and full-view dialogs, per-page config ownership. |
| `projectDashboardLayout.ts` | The saved layout per machine and project, the store and its actions (`setLayout`, widgets, look). |
| `projectDashboardData.ts` | The data scope, the snapshot, `usePinnedActiveRead`, the issue merge. |
| `projectWidgetCatalog.ts`, `projectWidgetRegistry.tsx` | The 14 widgets: titles, shapes for the grid, data domains; lazy widget chunks and the error boundary. |
| `projectDashboardPack.ts`, `ProjectWidgetGrid.tsx` | Packing with the Home engine plus the fill pass; the grid and edit mode. |
| `widgets/*.tsx`, `widgets/visuals.tsx` | The widgets and their shared pictures (PR state tile, checks ring, diff bar, gauges, run strip). |
| `PageSettingsPopover.tsx`, `ProjectEditBar.tsx`, `ProjectWidgetGallery.tsx` | Page settings, the edit bar, Add widget with live previews. |
| `NewChatPageSettings.tsx`, `openPageEditor.ts` | Settings › Appearance › New chat page; the way into edit mode from Settings and the palette. |
| `useActiveDashboardScope.ts`, `useProjectLogo.ts` | The page's project and machine; the project logo. |
| `projectDashboardAnalytics.ts` | Adoption facts (`docs/logging.md`, "New-chat page"). |
| `main/services/prs/prService.ts` (`getBranchRuns`) | The CI runs read. |
