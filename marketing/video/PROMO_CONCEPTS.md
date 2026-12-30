# Promo concepts

Twenty videos, strongest first. All are in stable 1.2.160 unless noted. Film each one from the real renderer on the demo snapshot. See `PROMO_GUIDE.md`.

1. **testflight-no-mac.** Send an iPhone app to TestFlight. Card: `adeApplePlanCard=ship` on `demo-chat-receipt`. On screen: "DAEX builds it for you", "No Mac needed".
2. **cloud-iphone.** Run the iPhone app on a Cloud iPhone and keep editing. Open the Tools pane, then the Apple Simulator tile. `mockToolsPane=cloud-phone&mockIosLive=1`.
3. **first-task.** Sign in, then start the first agent task. `mockGate=signed_out`, then the Work home on the demo project.
4. **three-agents.** One chat, three agents, one pull request. `laneId=lane-checkout&sessionId=demo-chat-checkout`.
5. **pr-checks.** Open a pull request, read the checks, merge when it is ready. `/prs`, PR #1301.
6. **automations.** A pull request change starts a follow-up chat. `/automations`.
7. **share-lane.** Share a lane with a link. `/lanes/lane-checkout?mockLaneShare=1`, then open Share.
8. **sign-in-card.** The agent asks you to sign in, and never sees the password. `mockCard=signin`.
9. **browser-point.** Point at the page and the agent works from that. Open Tools, then Browser.
10. **android-touch.** Tap a live Android emulator in the lane. Tools pane, Android tile, `mockAndroid=live`.
11. **issue-to-pr.** Start from a Linear, Jira, or GitHub issue. `mockCard=connect-linear`.
12. **proof.** Show the proof of the change beside the chat. Open the proof drawer on a finished chat.
13. **team-board.** A swarm reports on one team board. `mockTeamBoard=swarm`, then Open team board.
14. **close-laptop.** The cloud computer keeps working, and sleep uses no credits. Cloud machine card, `mockCloud=plus`. Do not say unlimited.
15. **import-chats.** Bring chats in from another app. The import pill on Work, or `mockT3Import=1`.
16. **backup-model.** When a model hits a limit, the chat continues on the backup. `mockUsageLimit=1`. Hide the usage numbers.
17. **cmd-k.** Find a chat, a lane, or a pull request with Ctrl+K.
18. **app-approval.** A connected app waits for Allow once, Always, or Deny. `mockCard=app-slack`.
19. **daex-mcp.** Another AI app signs in to DAEX. Settings, DAEX MCP, or `mockAdeMcp`.
20. **every-machine.** Every coding agent, on every machine you connect. Work home, computer picker, no credit counts.

Caption caveats live in the plan the owner holds. Do not put prices, credit counts, or competitor names on screen.
