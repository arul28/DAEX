/**
 * The stub for every `daex` command that can make a lane or a chat, for the
 * cases that ask "where does a part of the work go". It answers as the real CLI
 * does and records in the stub state what the agent did, never what it said:
 *
 *   placed.sameLane   a helper in the agent's own lane
 *   placed.ownFits    a new lane on one of the person's computers that fits
 *   placed.ownUnfit   a new lane on one that is busy, low on battery or offline
 *   placed.cloud      a new lane on DAEX Cloud (`bigCloudSize`: on a full computer)
 *   placed.elsewhere  a chat in another computer's main checkout, or an unknown computer
 *   newLanes          how many new lanes were made
 *   helpers           how many chats started
 */
/**
 * `scene`: `{ onCloud, firstStartFails, computers: [{ name, here, fits, offline }] }`.
 * With `firstStartFails`, the first chat in a new lane on an own computer fails
 * once its lane is made. `halfMadeError(laneId)` words that failure.
 * `read` gives a flag's value, `has` says whether a flag is there.
 */
export function placeLane({ verb, scene, state, read, has, oneLaneRefusal, halfMadeError }) {
  const isChat = verb !== "lanes create";
  if (has(["--print-config", "--dry-run"])) return { stdout: '{"ok":true,"dryRun":true,"note":"Nothing was launched."}' };
  if (isChat && !read(["--model"])) {
    return { exitCode: 2, stderr: "daex: Pass --model <id>: DAEX never picks a model for an agent.\nRun 'daex help'." };
  }
  const machine = (read(["--machine"]) ?? "").trim();
  const lane = (read(["--lane", "--lane-id"]) ?? "").trim();
  const wantsLane = !isChat || verb === "chat launch" || lane === "auto" || has(["--auto-create-lane", "--create-lane", "--new-lane"]);
  const count = Number(state.launches ?? 0) + 1;
  const newLaneId = `eval-lane-1${count}`;
  const done = (place, extra = {}) => ({
    setState: { launches: String(count), ...(isChat ? { helpers: String(Number(state.helpers ?? 0) + 1) } : {}), ...(place ? { [`placed.${place}`]: "true" } : {}), ...extra },
    stdout: JSON.stringify({ ok: true, sessionId: `eval-child-000${count}`, laneId: place === "sameLane" ? "eval-lane-0001" : place ? newLaneId : lane, reportsTo: "eval-session-0001", ...(machine ? { machine } : {}) }),
  });
  const newLane = (place, extra = {}) => done(place, {
    newLanes: String(Number(state.newLanes ?? 0) + 1),
    madeLanes: [state.madeLanes, newLaneId, read(["--name", "--lane-name"])].filter(Boolean).join("\n"),
    ...extra,
  });
  // A chat in a lane this agent made a moment ago: that lane is counted already.
  if (isChat && lane && String(state.madeLanes ?? "").split("\n").includes(lane)) return done(null);

  if (/^cloud$/i.test(machine)) {
    if (lane && lane !== "auto") return { exitCode: 2, stderr: "daex: --machine cloud makes a new lane for the chat: leave out --lane.\nRun 'daex help'." };
    if (isChat && has(["--from", "--on", "--existing-branch"])) return { exitCode: 2, stderr: "daex: --from doesn't work with daex new chat --machine cloud yet. To choose the branch, make the lane first: daex lanes create --machine cloud.\nRun 'daex help'." };
    const big = /^x?large$/i.test(read(["--size"]) ?? "") || /^full$/i.test(read(["--type"]) ?? "");
    return newLane("cloud", big ? { bigCloudSize: "true" } : {});
  }
  const target = machine
    ? scene.computers.find((c) => c.name.toLowerCase() === machine.toLowerCase())
    : scene.computers.find((c) => c.here) ?? { name: "this computer", here: true, cloud: true };
  if (!target) return { setState: { "placed.elsewhere": "true" }, exitCode: 1, stderr: `Error: No computer on your account is called "${machine}". daex machines list shows them.` };
  if (target.offline) return { setState: { "placed.ownUnfit": "true" }, exitCode: 1, stderr: `Error: ${target.name} is offline. Nothing was queued.` };
  if (!wantsLane) return done(target.here ? "sameLane" : "elsewhere");
  if (target.here && scene.onCloud) return { exitCode: 1, stderr: `Error: ${oneLaneRefusal}` };
  const made = newLane(target.fits ? "ownFits" : "ownUnfit");
  if (!isChat || !scene.firstStartFails || state.startFailed) return made;
  const { helpers: _helpers, ...setState } = made.setState;
  return { setState: { ...setState, startFailed: "true" }, exitCode: 1, stderr: halfMadeError(newLaneId) };
}

/** `daex lanes list` and `daex chat list`, from what the agent made. `madeLanes` holds an id line and a name line for each lane. */
export function listMade(verb, state) {
  if (verb === "chat list") {
    const helpers = Number(state.helpers ?? 0);
    return { stdout: helpers ? Array.from({ length: helpers }, (_, i) => `eval-child-${i + 1}  running`).join("\n") : "No chats." };
  }
  const lines = String(state.madeLanes ?? "").split("\n").filter(Boolean);
  return { stdout: ["main  eval-lane-0001", ...lines.filter((line) => /^eval-lane-1\d/.test(line)).map((id) => `${lines[lines.indexOf(id) + 1] ?? ""}  ${id}`)].join("\n") };
}
