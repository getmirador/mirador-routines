import { afterEach, beforeEach, describe, expect, test, setSystemTime } from "bun:test";
import host, { GOAL_TOOL, NOTE_MOST_CHARACTERS, NOTE_TOOL, checkAll, checkRooms, comesUp, promptFor, roomPromptFor, tellRoomRunAnswered, watchWorkspaces, type Note, type RoomRoutine, type RoomRun, type Routine, type Run, type ShownRoomRoutine, type ShownRoutine } from "../host.ts";
import type { PluginActivityEvent, PluginBackgroundContext, PluginRoomAgent, RoomPluginPost, RoomTabContext, StartedConversation, WorkspaceConversationStart, WorkspaceTabContext } from "../mirador/api.ts";
import { runTitle, type Schedule } from "../schedule.ts";

/** A workspace's storage as a plain object, so a test can see what the plugin kept. */
function storageOf(initial: Record<string, unknown> = {}) {
  const kept = { ...initial };
  return { kept, get: (key: string) => kept[key], set: (key: string, value: unknown) => void (kept[key] = value) };
}

interface FakeWorkspace {
  id: string;
  name: string;
  folder: string;
  kept: Record<string, unknown>;
  started: WorkspaceConversationStart[];
  /** The conversations the plugin brought up from a fold into the list. */
  broughtUp: string[];
  /** The profiles whose agent the tab asked what it offers. */
  asked: string[];
  refreshes: number;
}

/** A background context over the workspaces named, whose conversations start on `id` and whose tabs count refreshes. */
function fakeContext(workspaces: { id: string; name: string; routines?: unknown[]; fired?: Record<string, number>; runs?: Run[] }[]) {
  const made: FakeWorkspace[] = [];
  const contexts = new Map<string, WorkspaceTabContext>();
  for (const { id, name, routines = [], fired = {}, runs = [] } of workspaces) {
    const storage = storageOf({ routines, fired, runs });
    const workspace: FakeWorkspace = { id, name, folder: `/tmp/${name}`, kept: storage.kept, started: [], broughtUp: [], asked: [], refreshes: 0 };
    made.push(workspace);
    contexts.set(id, {
      workspace: { id, name, folder: workspace.folder },
      storage,
      sharedStorage: storage,
      changed: () => workspace.refreshes++,
      profiles: () => [
        { id: "daily", name: "Daily", agent: "claude", model: { id: "opus", name: "Opus 5.5" }, effort: "high" },
        { id: "local", name: "Local", agent: "pi", model: null, effort: null },
      ],
      startConversation: async (start) => {
        workspace.started.push(start);
        return { id: `c-${workspace.started.length}`, profile: start.profileId } as StartedConversation;
      },
      bringUp: (conversationId) => void workspace.broughtUp.push(conversationId),
      profileChoices: async (profileId) => {
        workspace.asked.push(profileId);
        return { models: [{ id: "opus", name: "Opus 5.5" }, { id: "haiku", name: "Haiku 5.5" }], efforts: [{ id: "low", name: "Low" }, { id: "high", name: "High" }] };
      },
    });
  }
  const shared = storageOf();
  const context: PluginBackgroundContext = {
    workspaces: () => [...contexts.values()].map((each) => each.workspace),
    inWorkspace: (workspaceId) => {
      const found = contexts.get(workspaceId);
      if (!found) throw new Error(`No workspace ${workspaceId} is open in Mirador.`);
      return found;
    },
    storage: shared,
  };
  return { context, workspaces: made, tabContext: (id: string) => contexts.get(id)! };
}

const routine = (over: Partial<Routine> & { id: string }): Routine => ({
  id: over.id,
  name: over.name ?? "Check e2e results",
  profile: over.profile ?? { id: "daily", name: "Daily" },
  ...(over.model !== undefined && { model: over.model }),
  ...(over.effort !== undefined && { effort: over.effort }),
  what: over.what ?? "Read the newest e2e results",
  outcome: over.outcome ?? "a page listing what failed and why",
  schedule: over.schedule ?? ({ kind: "weekdays", time: "09:00" } as Schedule),
  on: over.on ?? true,
  ...(over.until !== undefined && { until: over.until }),
  ...(over.runsInList !== undefined && { runsInList: over.runsInList }),
  ...(over.goal !== undefined && { goal: over.goal }),
});

const at = (day: number, hour: number, minute = 0) => new Date(2026, 10, day, hour, minute);
const runsKept = (workspace: FakeWorkspace) => workspace.kept["runs"] as Run[];

describe("a routine that is due", () => {
  let workspaces: ReturnType<typeof fakeContext>;

  beforeEach(() => {
    workspaces = fakeContext([{ id: "w1", name: "shop", routines: [routine({ id: "r1" })] }]);
  });

  test("starts its own conversation at its slot, titled after the routine and dated", async () => {
    const started = await checkAll(workspaces.context, at(12, 9));
    expect(workspaces.workspaces[0]!.started).toEqual([
      { profileId: "daily", prompt: promptFor(routine({ id: "r1" })), title: "Check e2e results · 12 Nov" },
    ]);
    expect(started).toEqual([{ routineId: "r1", routineName: "Check e2e results", slot: at(12, 9).getTime(), startedAt: expect.any(Number), conversationId: "c-1", title: "Check e2e results · 12 Nov", status: "running", endedAt: null }]);
    expect(workspaces.workspaces[0]!.refreshes).toBe(1);
  });

  test("runs once per slot: the next look at the clock finds nothing due", async () => {
    await checkAll(workspaces.context, at(12, 9));
    expect(await checkAll(workspaces.context, at(12, 9, 30))).toEqual([]);
    expect(await checkAll(workspaces.context, at(13, 8))).toEqual([]);
    const friday = await checkAll(workspaces.context, at(13, 9, 5));
    expect(friday.map((run) => run.title)).toEqual(["Check e2e results · 13 Nov"]);
    expect(await checkAll(workspaces.context, at(16, 8, 59))).toEqual([]);
    const monday = await checkAll(workspaces.context, at(16, 9, 5));
    expect(monday.map((run) => run.title)).toEqual(["Check e2e results · 16 Nov"]);
    expect(await checkAll(workspaces.context, at(17, 8))).toEqual([]);
  });

  test("a week missed while the Mac slept comes back as one run, on Monday", async () => {
    await checkAll(workspaces.context, at(6, 9));
    const runs = await checkAll(workspaces.context, at(16, 18));
    expect(runs).toHaveLength(1);
    expect(runs[0]!.slot).toBe(at(16, 9).getTime());
    expect(await checkAll(workspaces.context, at(16, 18, 1)), "the slots in between don't follow one by one").toEqual([]);
  });

  test("a routine switched off runs nowhere, and one with a schedule that can't be read holds the others back nowhere", async () => {
    const mixed = fakeContext([
      {
        id: "w1",
        name: "shop",
        routines: [routine({ id: "off", on: false }), routine({ id: "broken", name: "Broken", schedule: { kind: "cron", cron: "nonsense" } }), routine({ id: "fine", name: "Fine" })],
      },
    ]);
    const runs = await checkAll(mixed.context, at(12, 9));
    expect(runs.map((run) => run.routineName)).toEqual(["Fine"]);
    expect(mixed.workspaces[0]!.started.map(({ prompt }) => prompt)).toEqual([promptFor(routine({ id: "fine", name: "Fine" }))]);
  });

  test("keeps its runs in its own workspace, apart from another's", async () => {
    const two = fakeContext([
      { id: "w1", name: "shop", routines: [routine({ id: "r1", name: "Shop check" })] },
      { id: "w2", name: "home", routines: [routine({ id: "r2", name: "Home check" })] },
    ]);
    await checkAll(two.context, at(12, 9));
    expect(runsKept(two.workspaces[0]!).map((run) => run.routineName)).toEqual(["Shop check"]);
    expect(runsKept(two.workspaces[1]!).map((run) => run.routineName)).toEqual(["Home check"]);
    expect(two.workspaces.map((workspace) => workspace.refreshes)).toEqual([1, 1]);
  });

  test("starts on the model and effort the routine chose, and one that chose none, or was saved before it could, on the profile's own", async () => {
    const chosen = routine({ id: "r1", model: { id: "haiku", name: "Haiku 5.5" }, effort: { id: "low", name: "Low" } });
    const own = routine({ id: "r2", name: "Profile's own", model: null, effort: null });
    const older = routine({ id: "r3", name: "Saved before models" });
    expect("model" in older).toBe(false);
    const { context, workspaces: [workspace] } = fakeContext([{ id: "w1", name: "shop", routines: [chosen, own, older] }]);
    await checkAll(context, at(12, 9));
    expect(workspace!.started.map(({ profileId, model, effort }) => ({ profileId, model, effort }))).toEqual([
      { profileId: "daily", model: "haiku", effort: "low" },
      { profileId: "daily", model: undefined, effort: undefined },
      { profileId: "daily", model: undefined, effort: undefined },
    ]);
  });

  test("a conversation that can't be started is a failed run that keeps why, and the rest still run", async () => {
    const broken = fakeContext([{ id: "w1", name: "shop", routines: [routine({ id: "r1", name: "Refused" }), routine({ id: "r2", name: "Fine", profile: { id: "local", name: "Local" } })] }]);
    broken.tabContext("w1").startConversation = async ({ profileId }) => {
      if (profileId === "daily") throw new Error("The agent didn't start.");
      return { id: "c-fine", profile: "Local" };
    };
    const runs = await checkAll(broken.context, at(12, 9));
    expect(runs[0]).toMatchObject({ status: "failed", conversationId: "", endedAt: expect.any(Number), problem: "The agent didn't start." });
    expect(runs[1]).toMatchObject({ status: "running", conversationId: "c-fine" });
    expect(runsKept(broken.workspaces[0]!)[0]!.problem).toBe("The agent didn't start.");
  });

  test("runs on its profile renamed since it was saved, and keeps the profile's new name, to name it by should it go", async () => {
    const renamed = fakeContext([{ id: "w1", name: "shop", routines: [routine({ id: "r1", profile: { id: "daily", name: "Daily gpt-6.1-sol" } })] }]);
    await checkAll(renamed.context, at(12, 9));
    expect(renamed.workspaces[0]!.started.map(({ profileId }) => profileId)).toEqual(["daily"]);
    expect((renamed.workspaces[0]!.kept["routines"] as Routine[])[0]!.profile).toEqual({ id: "daily", name: "Daily" });
    const state = host.workspaceTab!.state!(renamed.tabContext("w1") as never) as { routines: ShownRoutine[] };
    expect(state.routines[0]).toMatchObject({ profile: { id: "daily", name: "Daily" }, problem: null });
  });

  test("whose profile is gone fails without starting, saying which profile it was", async () => {
    const gone = fakeContext([{ id: "w1", name: "shop", routines: [routine({ id: "r1", profile: { id: "deleted", name: "Night runs" } })] }]);
    const runs = await checkAll(gone.context, at(12, 9));
    expect(gone.workspaces[0]!.started).toEqual([]);
    expect(runs[0]).toMatchObject({ status: "failed", problem: "the profile it runs on, Night runs, is gone; edit it to choose another" });
  });
});

describe("the tab", () => {
  test("shows the routines with what they say and when they next run, the runs newest first, and the profiles", () => {
    const { tabContext } = fakeContext([{ id: "w1", name: "shop", routines: [routine({ id: "r1" })] }]);
    const state = host.workspaceTab!.state!(tabContext("w1") as never) as { routines: ShownRoutine[]; runs: unknown[]; profiles: unknown[] };
    expect(state.routines[0]).toMatchObject({ words: "Weekdays at 09:00", nextRun: expect.stringContaining("· 09:00") });
    const { nextRunAt, upcoming } = state.routines[0]!;
    expect(nextRunAt).toBe(upcoming[0]!);
    expect(upcoming.length, "a week of weekdays").toBeGreaterThanOrEqual(5);
    expect(upcoming.every((slot) => new Date(slot).getHours() === 9 && slot > Date.now() && slot <= Date.now() + 7 * 24 * 3_600_000)).toBe(true);
    expect(state.runs).toEqual([]);
    expect(state.profiles).toEqual([
      { id: "daily", name: "Daily", agent: "claude", model: "Opus 5.5", modelId: "opus", effort: "high" },
      { id: "local", name: "Local", agent: "pi", model: null, modelId: null, effort: null },
    ]);
  });

  test("flags a routine whose profile is gone, naming it, and won't save one without a profile", async () => {
    const { tabContext, workspaces } = fakeContext([{ id: "w1", name: "shop", routines: [routine({ id: "r1", profile: { id: "deleted", name: "Night runs" } })] }]);
    const state = host.workspaceTab!.state!(tabContext("w1") as never) as { routines: ShownRoutine[] };
    expect(state.routines[0]).toMatchObject({ profile: { id: "deleted", name: "Night runs" }, problem: "the profile it runs on, Night runs, is gone; edit it to choose another" });
    const unchanged = routine({ id: "r1", profile: { id: "deleted", name: "Night runs" }, name: "Edited" });
    expect(() => host.workspaceTab!.action!({ kind: "save", routine: unchanged }, tabContext("w1") as never)).toThrow("Choose a profile for it to run on.");
    expect((workspaces[0]!.kept["routines"] as Routine[])[0]!.name).toBe("Check e2e results");
    await host.workspaceTab!.action!({ kind: "save", routine: { ...unchanged, profile: { id: "local", name: "local" } } }, tabContext("w1") as never);
    expect((workspaces[0]!.kept["routines"] as Routine[])[0]!.profile, "the name is the profile's own").toEqual({ id: "local", name: "Local" });
  });

  test("a routine saved naming its profile takes that profile's id and name, whatever the name's case, and is kept so", () => {
    const named = (id: string, profile: string) => ({ ...routine({ id }), profile });
    const { tabContext, workspaces } = fakeContext([{ id: "w1", name: "shop", routines: [named("r1", "daily "), named("r2", "Pi LLM-GW gpt-6.1-sol")] }]);
    const state = host.workspaceTab!.state!(tabContext("w1") as never) as { routines: ShownRoutine[] };
    expect((workspaces[0]!.kept["routines"] as Routine[]).map(({ profile }) => profile)).toEqual([
      { id: "daily", name: "Daily" },
      { id: "", name: "Pi LLM-GW gpt-6.1-sol" },
    ]);
    expect(state.routines.map(({ profile, problem }) => ({ profile, problem }))).toEqual([
      { profile: { id: "daily", name: "Daily" }, problem: null },
      { profile: { id: "", name: "Pi LLM-GW gpt-6.1-sol" }, problem: "the profile it runs on, Pi LLM-GW gpt-6.1-sol, is gone; edit it to choose another" },
    ]);
  });

  test("saves a routine the user writes, keeps its own copy of the list, and takes it out again", async () => {
    const { tabContext, workspaces } = fakeContext([{ id: "w1", name: "shop" }]);
    const context = tabContext("w1");
    const written = routine({ id: "r1", name: "Nightly build" });
    const saved = await host.workspaceTab!.action!({ kind: "save", routine: written }, context as never);
    expect(saved).toMatchObject({ name: "Nightly build", words: "Weekdays at 09:00" });
    expect(workspaces[0]!.kept["routines"]).toEqual([written]);
    const edited = await host.workspaceTab!.action!({ kind: "save", routine: { ...written, on: false } }, context as never);
    expect((workspaces[0]!.kept["routines"] as Routine[]).map(({ on }) => on)).toEqual([false]);
    expect(edited).toMatchObject({ on: false });
    await host.workspaceTab!.action!({ kind: "toggle", id: "r1" }, context as never);
    expect((workspaces[0]!.kept["routines"] as Routine[]).map(({ on }) => on)).toEqual([true]);
    await host.workspaceTab!.action!({ kind: "delete", id: "r1" }, context as never);
    expect(workspaces[0]!.kept["routines"]).toEqual([]);
  });

  test("keeps a routine's own fields, not what the tab showed beside them when it was edited", async () => {
    const { tabContext, workspaces } = fakeContext([{ id: "w1", name: "shop" }]);
    const written = routine({ id: "r1", model: { id: "haiku", name: "Haiku 5.5" }, effort: null });
    const asShown = { ...written, words: "Weekdays at 09:00", nextRun: "13 Nov · 09:00", nextRunAt: 1, upcoming: [1, 2], skipped: null, problem: null };
    await host.workspaceTab!.action!({ kind: "save", routine: asShown }, tabContext("w1") as never);
    expect(workspaces[0]!.kept["routines"]).toEqual([written]);
  });

  test("runs a routine now, dated today whatever its slot is, and lists it among the runs", async () => {
    const { tabContext, workspaces } = fakeContext([{ id: "w1", name: "shop", routines: [routine({ id: "r1" })] }]);
    const run = (await host.workspaceTab!.action!({ kind: "runNow", id: "r1" }, tabContext("w1") as never)) as Run;
    expect(run.title).toBe(runTitle("Check e2e results", new Date()));
    expect(workspaces[0]!.started).toHaveLength(1);
    expect(runsKept(workspaces[0]!)).toEqual([run]);
    expect(() => host.workspaceTab!.action!({ kind: "runNow", id: "gone" }, tabContext("w1") as never)).toThrow("That routine is not in this workspace any more.");
  });

  test("asks a profile's agent which models and efforts a routine can choose", async () => {
    const { tabContext, workspaces } = fakeContext([{ id: "w1", name: "shop" }]);
    const choices = await host.workspaceTab!.action!({ kind: "choices", profileId: "local" }, tabContext("w1") as never);
    expect(choices).toEqual({ models: [{ id: "opus", name: "Opus 5.5" }, { id: "haiku", name: "Haiku 5.5" }], efforts: [{ id: "low", name: "Low" }, { id: "high", name: "High" }] });
    expect(workspaces[0]!.asked).toEqual(["local"]);
  });

  test("previews a schedule the user is writing, saying what is wrong with one that isn't readable", async () => {
    const { tabContext } = fakeContext([{ id: "w1", name: "shop" }]);
    const preview = (await host.workspaceTab!.action!({ kind: "describe", schedule: { kind: "cron", cron: "*/20 * * * *" } }, tabContext("w1") as never)) as ShownRoutine;
    expect(preview.words).toBe('Cron "*/20 * * * *"');
    expect(preview.problem).toBeNull();
    expect(preview.upcoming, "a busy schedule's week is cut short").toHaveLength(200);
    expect(preview.upcoming[1]! - preview.upcoming[0]!).toBe(20 * 60_000);
    const broken = (await host.workspaceTab!.action!({ kind: "describe", schedule: { kind: "daily", time: "9am" } }, tabContext("w1") as never)) as ShownRoutine;
    expect(broken.problem).toContain("is not a time like 07:30");
    expect(broken).toMatchObject({ nextRunAt: null, upcoming: [] });
  });
});

describe("skipping a routine's next run", () => {
  let workspaces: ReturnType<typeof fakeContext>;
  const act = (action: unknown) => host.workspaceTab!.action!(action, workspaces.tabContext("w1") as never);
  const shown = () => (host.workspaceTab!.state!(workspaces.tabContext("w1") as never) as { routines: ShownRoutine[] }).routines[0]!;
  const kept = () => workspaces.workspaces[0]!.kept;

  beforeEach(() => {
    workspaces = fakeContext([{ id: "w1", name: "shop", routines: [routine({ id: "r1" })] }]);
    setSystemTime(at(12, 8));
  });
  afterEach(() => setSystemTime());

  test("starts nothing at the skipped slot, counts down to the one after, and runs that one", async () => {
    expect(await act({ kind: "skipNext", id: "r1" })).toBe(at(12, 9).getTime());
    expect(shown()).toMatchObject({ skipped: at(12, 9).getTime(), nextRunAt: at(13, 9).getTime() });
    expect(shown().upcoming[0], "the week still shows the skipped slot").toBe(at(12, 9).getTime());
    const refreshesBefore = workspaces.workspaces[0]!.refreshes;
    expect(await checkAll(workspaces.context, at(12, 9))).toEqual([]);
    expect(workspaces.workspaces[0]!.started).toEqual([]);
    expect(workspaces.workspaces[0]!.refreshes, "the tab hears the skip is used up").toBe(refreshesBefore + 1);
    expect(kept()["skipped"]).toEqual({});
    expect((await checkAll(workspaces.context, at(13, 9))).map((run) => run.title)).toEqual(["Check e2e results · 13 Nov"]);
  });

  test("Don't skip puts the run back", async () => {
    await act({ kind: "skipNext", id: "r1" });
    await act({ kind: "dontSkip", id: "r1" });
    expect(shown()).toMatchObject({ skipped: null, nextRunAt: at(12, 9).getTime() });
    expect((await checkAll(workspaces.context, at(12, 9))).map((run) => run.title)).toEqual(["Check e2e results · 12 Nov"]);
  });

  test("skips a slot that came due but hasn't started yet, rather than the one after it", async () => {
    kept()["fired"] = { r1: at(11, 9).getTime() };
    setSystemTime(new Date(at(12, 9).getTime() + 20_000));
    expect(await act({ kind: "skipNext", id: "r1" })).toBe(at(12, 9).getTime());
    expect(await checkAll(workspaces.context, new Date(at(12, 9).getTime() + 30_000))).toEqual([]);
  });

  test("a skip the Mac slept past is dropped, and the slot after it still runs once", async () => {
    kept()["fired"] = { r1: at(11, 9).getTime() };
    kept()["skipped"] = { r1: at(12, 9).getTime() };
    const ran = [...(await checkAll(workspaces.context, at(13, 10))), ...(await checkAll(workspaces.context, at(13, 10, 1)))];
    expect(ran.map((run) => run.title)).toEqual(["Check e2e results · 13 Nov"]);
    expect(kept()["skipped"]).toEqual({});
  });

  test("a skip whose slot the Mac slept through, on a routine only ever run by hand, is dropped without a run", async () => {
    await act({ kind: "runNow", id: "r1" });
    await act({ kind: "skipNext", id: "r1" });
    const refreshesBefore = workspaces.workspaces[0]!.refreshes;
    expect(await checkAll(workspaces.context, at(13, 8))).toEqual([]);
    expect(kept()["skipped"]).toEqual({});
    expect(workspaces.workspaces[0]!.refreshes, "the tab stops showing the skip").toBe(refreshesBefore + 1);
    expect(workspaces.workspaces[0]!.started, "only the run by hand").toHaveLength(1);
  });

  test("a new schedule, switching off or deleting drops the skip; any other edit keeps it", async () => {
    await act({ kind: "skipNext", id: "r1" });
    await act({ kind: "save", routine: routine({ id: "r1", name: "Renamed" }) });
    expect(shown().skipped).toBe(at(12, 9).getTime());
    await act({ kind: "save", routine: routine({ id: "r1", schedule: { kind: "daily", time: "10:00" } }) });
    expect(shown()).toMatchObject({ skipped: null, nextRunAt: at(12, 10).getTime() });
    await act({ kind: "skipNext", id: "r1" });
    await act({ kind: "toggle", id: "r1" });
    expect(kept()["skipped"]).toEqual({});
    await act({ kind: "skipNext", id: "r1" });
    await act({ kind: "delete", id: "r1" });
    expect(kept()["skipped"]).toEqual({});
  });

  test("a routine whose schedule can't be read has nothing to skip", async () => {
    await act({ kind: "save", routine: routine({ id: "r1", schedule: { kind: "daily", time: "9am" } }) });
    expect(await act({ kind: "skipNext", id: "r1" })).toBeNull();
    expect(kept()["skipped"]).not.toHaveProperty("r1");
  });
});

describe("a routine that starts over", () => {
  afterEach(() => setSystemTime());

  test("switched back on, it starts from now: the slots that passed while it was off don't run", async () => {
    const { context, tabContext } = fakeContext([{ id: "w1", name: "shop", routines: [routine({ id: "r1" })], fired: { r1: at(12, 9).getTime() } }]);
    setSystemTime(at(12, 10));
    await host.workspaceTab!.action!({ kind: "toggle", id: "r1" }, tabContext("w1") as never);
    setSystemTime(at(16, 10));
    await host.workspaceTab!.action!({ kind: "toggle", id: "r1" }, tabContext("w1") as never);
    expect(await checkAll(context, at(16, 10))).toEqual([]);
    expect((await checkAll(context, at(17, 9))).map((run) => run.title)).toEqual(["Check e2e results · 17 Nov"]);
  });

  test("given a new schedule, it starts from now: today's slot of it that already passed doesn't run at once", async () => {
    const daily = (time: string) => routine({ id: "r1", schedule: { kind: "daily", time } });
    const { context, tabContext } = fakeContext([{ id: "w1", name: "shop", routines: [daily("09:00")], fired: { r1: at(12, 9).getTime() } }]);
    setSystemTime(at(12, 11));
    await host.workspaceTab!.action!({ kind: "save", routine: daily("10:00") }, tabContext("w1") as never);
    expect(await checkAll(context, at(12, 11))).toEqual([]);
    expect((await checkAll(context, at(13, 10))).map((run) => run.title)).toEqual(["Check e2e results · 13 Nov"]);
  });

  test("switched on while another routine's conversation is starting, it still starts from now", async () => {
    const { context, tabContext, workspaces } = fakeContext([
      { id: "w1", name: "shop", routines: [routine({ id: "r1" }), routine({ id: "r2", name: "Off", on: false }), routine({ id: "r3", name: "Third" })], fired: { r2: at(9, 9).getTime() } },
    ]);
    const tab = tabContext("w1");
    const starting = tab.startConversation;
    tab.startConversation = async (start) => {
      if (workspaces[0]!.started.length === 0) await host.workspaceTab!.action!({ kind: "toggle", id: "r2" }, tab as never);
      return starting(start);
    };
    setSystemTime(at(12, 9));
    expect((await checkAll(context, at(12, 9))).map((run) => run.routineName)).toEqual(["Check e2e results", "Third"]);
    expect((workspaces[0]!.kept["fired"] as Record<string, number>)["r2"]).toBe(at(12, 9).getTime());
    expect(await checkAll(context, at(12, 9, 1))).toEqual([]);
  });

  test("edited in any other way, it keeps its place: a slot due now still runs", async () => {
    const { context, tabContext } = fakeContext([{ id: "w1", name: "shop", routines: [routine({ id: "r1" })], fired: { r1: at(11, 9).getTime() } }]);
    setSystemTime(at(12, 9));
    await host.workspaceTab!.action!({ kind: "save", routine: routine({ id: "r1", name: "Renamed" }) }, tabContext("w1") as never);
    expect((await checkAll(context, at(12, 9))).map((run) => run.title)).toEqual(["Renamed · 12 Nov"]);
  });
});

describe("a run's conversation ending", () => {
  const event = (conversationId: string, ended: "finished" | "failed" | "stopped"): PluginActivityEvent => ({
    kind: "turn-ended",
    ended,
    conversationId,
    conversationTitle: "Check e2e results · 12 Nov",
    at: at(12, 9, 40).getTime(),
  });

  test("marks the run that ended, in the workspace it belongs to, and leaves the others", async () => {
    const two = fakeContext([
      { id: "w1", name: "shop", routines: [routine({ id: "r1", name: "Shop check" })] },
      { id: "w2", name: "home", routines: [routine({ id: "r2", name: "Home check" })] },
    ]);
    watchWorkspaces(two.context);
    await checkAll(two.context, at(12, 9));
    host.activity!(event("c-1", "finished"), { storage: two.tabContext("w1").sharedStorage } as never);
    expect(runsKept(two.workspaces[0]!).map(({ status, endedAt }) => ({ status, endedAt }))).toEqual([{ status: "finished", endedAt: at(12, 9, 40).getTime() }]);
    expect(runsKept(two.workspaces[1]!).map(({ status }) => status)).toEqual(["running"]);
    host.activity!(event("c-1", "failed"), { storage: two.tabContext("w1").sharedStorage } as never);
    expect(runsKept(two.workspaces[0]!)[0]!.status).toBe("finished");
  });

  test("hears of conversations it didn't start, and of a turn that only began", async () => {
    const { context, workspaces } = fakeContext([{ id: "w1", name: "shop", routines: [routine({ id: "r1" })] }]);
    watchWorkspaces(context);
    await checkAll(context, at(12, 9));
    const before = runsKept(workspaces[0]!)[0]!.status;
    host.activity!(event("someone-else", "finished"), { storage: storageOf() } as never);
    host.activity!({ kind: "turn-started", conversationId: "c-1", conversationTitle: "t", at: 1 } as PluginActivityEvent, { storage: storageOf() } as never);
    expect(runsKept(workspaces[0]!)[0]!.status).toBe(before);
  });

  test("a run left working when Mirador stopped is said stopped, and its slot is not run again", async () => {
    const runs = [{ routineId: "r1", routineName: "Check e2e results", slot: at(13, 9).getTime(), startedAt: at(13, 9).getTime(), conversationId: "c-1", title: "Check e2e results · 13 Nov", status: "running" as const, endedAt: null }];
    const restarted = fakeContext([{ id: "w1", name: "shop", routines: [routine({ id: "r1" })], fired: { r1: at(13, 9).getTime() }, runs }]);
    watchWorkspaces(restarted.context);
    expect(runsKept(restarted.workspaces[0]!).map(({ status }) => status)).toEqual(["stopped"]);
    expect(await checkAll(restarted.context, at(16, 9))).toHaveLength(1);
  });
});

describe("a routine with a last day", () => {
  afterEach(() => setSystemTime());
  const save = (context: WorkspaceTabContext, written: Routine) => host.workspaceTab!.action!({ kind: "save", routine: written }, context as never);

  test("runs on its last day and on none after it, not even for a slot missed before the end", async () => {
    const { context } = fakeContext([{ id: "w1", name: "shop", routines: [routine({ id: "r1", until: "2026-11-13" })], fired: { r1: at(12, 9).getTime() } }]);
    expect((await checkAll(context, at(13, 9))).map((run) => run.title)).toEqual(["Check e2e results · 13 Nov"]);
    expect(await checkAll(context, at(16, 9))).toEqual([]);
    const missed = fakeContext([{ id: "w1", name: "shop", routines: [routine({ id: "r1", until: "2026-11-13" })], fired: { r1: at(12, 9).getTime() } }]);
    expect(await checkAll(missed.context, at(14, 10)), "Friday's slot slept through, seen on Saturday").toEqual([]);
  });

  test("shows when it ends, with no slot after its last day, and none at all once it ended", () => {
    const { tabContext } = fakeContext([{ id: "w1", name: "shop", routines: [routine({ id: "r1", until: "2026-11-13" })] }]);
    setSystemTime(at(12, 10));
    const shown = () => (host.workspaceTab!.state!(tabContext("w1") as never) as { routines: ShownRoutine[] }).routines[0]!;
    expect(shown()).toMatchObject({ endsAt: at(14, 0).getTime() - 1, nextRunAt: at(13, 9).getTime(), upcoming: [at(13, 9).getTime()] });
    setSystemTime(at(16, 10));
    expect(shown()).toMatchObject({ endsAt: at(14, 0).getTime() - 1, nextRunAt: null, nextRun: null, upcoming: [] });
  });

  test("given a later last day once it ended, starts from now, with no catch-up run", async () => {
    const ended = routine({ id: "r1", until: "2026-11-13" });
    const { context, tabContext } = fakeContext([{ id: "w1", name: "shop", routines: [ended], fired: { r1: at(13, 9).getTime() } }]);
    setSystemTime(at(18, 10));
    await save(tabContext("w1"), { ...ended, until: "2026-11-30" });
    expect(await checkAll(context, at(18, 10))).toEqual([]);
    expect((await checkAll(context, at(19, 9))).map((run) => run.title)).toEqual(["Check e2e results · 19 Nov"]);
  });

  test("is saved with the day the editor sent, without one for an empty field, and not with one that isn't a day", async () => {
    const { tabContext, workspaces } = fakeContext([{ id: "w1", name: "shop" }]);
    await save(tabContext("w1"), routine({ id: "r1", until: "2026-11-30" }));
    expect((workspaces[0]!.kept["routines"] as Routine[])[0]!.until).toBe("2026-11-30");
    await save(tabContext("w1"), routine({ id: "r1", until: "" }));
    expect((workspaces[0]!.kept["routines"] as Routine[])[0]).not.toHaveProperty("until");
    for (const until of ["30/11/2026", "2026-02-30"]) {
      expect(() => save(tabContext("w1"), routine({ id: "r1", until }))).toThrow("Give the last day it runs as a date, or leave it empty.");
    }
  });
});

describe("a routine that keeps its runs in a fold", () => {
  const ending = (conversationId: string, ended: "finished" | "failed" | "stopped"): PluginActivityEvent => ({
    kind: "turn-ended",
    ended,
    conversationId,
    conversationTitle: "Price watch · 12 Nov",
    at: at(12, 9, 40).getTime(),
  });
  const reportGoal = (conversationId: string, met: boolean, summary: string) => host.tools[GOAL_TOOL]!.run({ met, summary }, { conversationId } as never);

  test("starts each run in the fold of its routine, named after it, and one that lets every run into the list in none", async () => {
    const { context, workspaces } = fakeContext([
      {
        id: "w1",
        name: "shop",
        routines: [routine({ id: "r1", name: "Price watch", runsInList: "failed" }), routine({ id: "r2", name: " ", runsInList: "goal", goal: "Under 100" }), routine({ id: "r3", name: "Every run" })],
      },
    ]);
    const runs = await checkAll(context, at(12, 9));
    expect(workspaces[0]!.started.map(({ fold }) => fold)).toEqual([{ key: "r1", name: "Price watch" }, { key: "r2", name: "Untitled routine" }, undefined]);
    expect(runs.map(({ inFold }) => inFold)).toEqual(["failed", "goal", undefined]);
  });

  test("whose goal decides, asks the run's agent to report on the goal with its tool", () => {
    const prompt = promptFor(routine({ id: "r1", runsInList: "goal", goal: "  The price is under 100  " }));
    expect(prompt).toContain("\n\nThe routine's goal: The price is under 100\nBefore you end, call the canvas tool routine_goal through use_tool");
    expect(promptFor(routine({ id: "r1", runsInList: "failed", goal: "ignored" }))).not.toContain("goal");
  });

  test("brings up a run that failed always, and under a goal one that met it or said nothing of it; one stopped or brought up already stays", () => {
    const run = (over: Partial<Run>): Run => ({ routineId: "r1", routineName: "Price watch", slot: 1, startedAt: 1, conversationId: "c-1", title: "t", status: "finished", endedAt: 2, ...over });
    const met = { met: true, summary: "99" };
    const notMet = { met: false, summary: "120" };
    expect(comesUp(run({ status: "failed" }))).toBe(false);
    expect(comesUp(run({ inFold: "failed", status: "failed" }))).toBe(true);
    expect(comesUp(run({ inFold: "failed", status: "finished" }))).toBe(false);
    expect(comesUp(run({ inFold: "goal", status: "failed", verdict: notMet }))).toBe(true);
    expect(comesUp(run({ inFold: "goal", status: "finished", verdict: met }))).toBe(true);
    expect(comesUp(run({ inFold: "goal", status: "finished" }))).toBe(true);
    expect(comesUp(run({ inFold: "goal", status: "finished", verdict: notMet }))).toBe(false);
    expect(comesUp(run({ inFold: "goal", status: "stopped" }))).toBe(false);
    expect(comesUp(run({ inFold: "goal", status: "finished", verdict: met, broughtUp: true }))).toBe(false);
  });

  test("keeps what the agent said of the goal, and brings the run up into the list as its turn ends only when the goal is met", async () => {
    const { context, workspaces } = fakeContext([{ id: "w1", name: "shop", routines: [routine({ id: "r1", name: "Price watch", runsInList: "goal", goal: "Under 100" })] }]);
    watchWorkspaces(context);
    await checkAll(context, at(12, 9));
    await checkAll(context, at(13, 9));
    expect(reportGoal("c-1", false, " 120 today ")).toBe("Noted: the goal isn't met.");
    expect(reportGoal("c-2", true, "99 today")).toBe("Noted: the goal is met.");
    host.activity!(ending("c-1", "finished"), { storage: storageOf() } as never);
    host.activity!(ending("c-2", "finished"), { storage: storageOf() } as never);
    expect(workspaces[0]!.broughtUp).toEqual(["c-2"]);
    expect(runsKept(workspaces[0]!).map(({ conversationId, verdict, broughtUp }) => ({ conversationId, verdict, broughtUp }))).toEqual([
      { conversationId: "c-1", verdict: { met: false, summary: "120 today" }, broughtUp: undefined },
      { conversationId: "c-2", verdict: { met: true, summary: "99 today" }, broughtUp: true },
    ]);
    host.activity!(ending("c-2", "finished"), { storage: storageOf() } as never);
    expect(workspaces[0]!.broughtUp, "once").toEqual(["c-2"]);
  });

  test("still marks the run ended when Mirador won't bring it up", async () => {
    const { context, workspaces, tabContext } = fakeContext([{ id: "w1", name: "shop", routines: [routine({ id: "r1", runsInList: "failed" })] }]);
    tabContext("w1").bringUp = () => {
      throw new Error("There is no conversation c-1 in this workspace.");
    };
    watchWorkspaces(context);
    await checkAll(context, at(12, 9));
    const logged = console.error;
    console.error = () => {};
    try {
      host.activity!(ending("c-1", "failed"), { storage: storageOf() } as never);
    } finally {
      console.error = logged;
    }
    expect(runsKept(workspaces[0]!)[0]).toMatchObject({ status: "failed", broughtUp: true });
  });

  test("hears no goal from a conversation that isn't one of its runs", () => {
    watchWorkspaces(fakeContext([{ id: "w1", name: "shop" }]).context);
    expect(() => reportGoal("someone-else", true, "done")).toThrow("This conversation isn't a routine's run, so it has no goal to report on.");
  });

  test("is saved with its choice of runs and its goal, and not under a goal left empty or a choice it doesn't know", async () => {
    const { tabContext, workspaces } = fakeContext([{ id: "w1", name: "shop" }]);
    const save = (written: Routine) => host.workspaceTab!.action!({ kind: "save", routine: written }, tabContext("w1") as never);
    await save(routine({ id: "r1", runsInList: "goal", goal: " Under 100 " }));
    expect((workspaces[0]!.kept["routines"] as Routine[])[0]).toMatchObject({ runsInList: "goal", goal: "Under 100" });
    await save(routine({ id: "r1", runsInList: "every", goal: "Under 100" }));
    expect((workspaces[0]!.kept["routines"] as Routine[])[0]).not.toContainAnyKeys(["runsInList", "goal"]);
    expect(() => save(routine({ id: "r1", runsInList: "goal", goal: "  " }))).toThrow("Write the goal a run has to meet to come into the list.");
    expect(() => save(routine({ id: "r1", runsInList: "some" as never }))).toThrow("Choose which runs come into the list: every, failed, goal.");
  });
});

test("a run's message says what to do, what should come of it, that it is a scheduled run, and asks for a note for the next", () => {
  expect(promptFor(routine({ id: "r1", what: "Read the newest e2e results", outcome: "a page listing what failed and why" }))).toBe(
    [
      "Read the newest e2e results",
      "",
      "---",
      'This is a scheduled run of the routine "Check e2e results". End with a page listing what failed and why.',
      "",
      "No earlier run of this routine left a note. Don't look for earlier runs in Mirador's files or its database.",
      "",
      "Before you end, call the canvas tool routine_note through use_tool, with text: a note for the routine's next run, in at most 4000 characters, saying what you found and what it should compare with or pick up.",
    ].join("\n"),
  );
  expect(promptFor(routine({ id: "r1", outcome: "  " }))).toContain("End with a short page saying what you found.");
});

describe("a run's note for the next run", () => {
  const leaveNote = (conversationId: string, text: unknown) => host.tools[NOTE_TOOL]!.run({ text }, { conversationId } as never);
  const ending = (conversationId: string, ended: "finished" | "failed"): PluginActivityEvent => ({
    kind: "turn-ended",
    ended,
    conversationId,
    conversationTitle: "Check e2e results",
    at: at(12, 9, 40).getTime(),
  });
  const noteFrom = (from: string, text: string): Note => ({ text, from, at: expect.any(Number) as unknown as number });

  test("goes into the next run's message, quoted under the run that left it, and the newest replaces the one before", async () => {
    const { context, workspaces } = fakeContext([{ id: "w1", name: "shop", routines: [routine({ id: "r1" })] }]);
    watchWorkspaces(context);
    await checkAll(context, at(12, 9));
    expect(leaveNote("c-1", "  3 open PRs: 41, 42, 45\nNone needs a review  ")).toBe("Noted: the routine's next run starts with this note.");
    await checkAll(context, at(13, 9));
    const second = workspaces[0]!.started[1]!.prompt;
    expect(second).toBe(promptFor(routine({ id: "r1" }), noteFrom("Check e2e results · 12 Nov", "3 open PRs: 41, 42, 45\nNone needs a review")));
    expect(second).toContain('The routine\'s run "Check e2e results · 12 Nov" left this note for the next one:\n\n> 3 open PRs: 41, 42, 45\n> None needs a review\n\n');
    expect(second).toContain("It replaces the previous run's note above, so carry over what still matters from it.");
    leaveNote("c-2", "PR 45 merged");
    await checkAll(context, at(16, 9));
    expect(workspaces[0]!.started[2]!.prompt).toContain("> PR 45 merged\n");
    expect(workspaces[0]!.started[2]!.prompt).not.toContain("41, 42");
  });

  test("stays as it was through runs that ended without leaving one, finished or failed, and goes only to its own routine", async () => {
    const { context, workspaces } = fakeContext([{ id: "w1", name: "shop", routines: [routine({ id: "r1" }), routine({ id: "r2", name: "Other" })] }]);
    watchWorkspaces(context);
    await checkAll(context, at(12, 9));
    leaveNote("c-1", "From the 12th");
    host.activity!(ending("c-1", "finished"), { storage: storageOf() } as never);
    host.activity!(ending("c-2", "finished"), { storage: storageOf() } as never);
    await checkAll(context, at(13, 9));
    host.activity!(ending("c-3", "finished"), { storage: storageOf() } as never);
    await checkAll(context, at(16, 9));
    host.activity!(ending("c-5", "failed"), { storage: storageOf() } as never);
    await checkAll(context, at(17, 9));
    const prompts = workspaces[0]!.started.map(({ prompt }) => prompt);
    expect(prompts[4], "r1 on the 16th, after a run that finished without one").toContain("> From the 12th");
    expect(prompts[6], "r1 on the 17th, after a run that failed").toContain("> From the 12th");
    expect(prompts[3], "r2 on the 13th").toContain("No earlier run of this routine left a note.");
  });

  test("goes into a run started by Run now, and only the routine's newest run leaves one: an older run asked later, or still at work, doesn't", async () => {
    const { context, workspaces, tabContext } = fakeContext([{ id: "w1", name: "shop", routines: [routine({ id: "r1" })] }]);
    watchWorkspaces(context);
    await checkAll(context, at(12, 9));
    leaveNote("c-1", "From the 12th");
    setSystemTime(at(12, 11));
    try {
      await host.workspaceTab!.action!({ kind: "runNow", id: "r1" }, tabContext("w1") as never);
    } finally {
      setSystemTime();
    }
    expect(workspaces[0]!.started[1]!.prompt).toContain("> From the 12th");
    expect(leaveNote("c-2", "From Run now")).toBe("Noted: the routine's next run starts with this note.");
    expect(leaveNote("c-1", "From the 12th, asked again")).toBe('Not kept: the routine\'s newer run "Check e2e results · 12 Nov" has started since, and its note is the one the next run gets.');
    await checkAll(context, at(13, 9));
    expect(workspaces[0]!.started[2]!.prompt).toContain("> From Run now\n");
  });

  test("is refused when empty, too long, from a conversation no routine started, or once its routine is deleted, which drops its note", async () => {
    const { context, workspaces, tabContext } = fakeContext([{ id: "w1", name: "shop", routines: [routine({ id: "r1" })] }]);
    watchWorkspaces(context);
    await checkAll(context, at(12, 9));
    expect(() => leaveNote("c-1", "   ")).toThrow("Write what the routine's next run should know.");
    expect(() => leaveNote("c-1", 42)).toThrow("Write what the routine's next run should know.");
    expect(() => leaveNote("c-1", "x".repeat(NOTE_MOST_CHARACTERS + 1))).toThrow(`Keep the note to 4000 characters; this one has 4001.`);
    expect(() => leaveNote("someone-else", "hi")).toThrow("This conversation isn't a routine's run, so no later run would read a note.");
    leaveNote("c-1", "kept");
    expect(workspaces[0]!.kept["notes"]).toEqual({ r1: noteFrom("Check e2e results · 12 Nov", "kept") });
    host.workspaceTab!.action!({ kind: "delete", id: "r1" }, tabContext("w1") as never);
    expect(workspaces[0]!.kept["notes"]).toEqual({});
    expect(() => leaveNote("c-1", "late")).toThrow("This run's routine was deleted, so no later run would read a note.");
  });

  test("is asked for after the goal the run reports on, when the routine has one, as a second call", () => {
    const prompt = promptFor(routine({ id: "r1", runsInList: "goal", goal: "No test fails" }), noteFrom("Check e2e results · 12 Nov", "All green"));
    expect(prompt.indexOf("> All green")).toBeLessThan(prompt.indexOf("The routine's goal: No test fails"));
    expect(prompt.indexOf("Before you end, call the canvas tool routine_goal")).toBeLessThan(prompt.indexOf("Also before you end, call the canvas tool routine_note"));
  });
});

describe("room routines", () => {
  interface FakeRoom {
    id: string;
    name: string;
    kept: Record<string, unknown>;
    posted: RoomPluginPost[];
    agents: PluginRoomAgent[];
    refreshes: number;
  }

  function fakeRoomContext(rooms: { id: string; name: string; routines?: RoomRoutine[]; fired?: Record<string, number>; runs?: RoomRun[]; agents?: PluginRoomAgent[] }[]) {
    const made: FakeRoom[] = [];
    const contexts = new Map<string, RoomTabContext>();
    for (const { id, name, routines = [], fired = {}, runs = [], agents = [{ id: "p1", name: "Builder", agent: "claude", brought: false, here: true }, { id: "b1", name: "Coder (Mia)", agent: "opencode", brought: true, here: true }] } of rooms) {
      const storage = storageOf({ routines, fired, runs });
      const room: FakeRoom = { id, name, kept: storage.kept, posted: [], agents, refreshes: 0 };
      made.push(room);
      contexts.set(id, {
        room: { id, name, workspace: { id: "w1", name: "App", folder: "/tmp/app" } },
        storage,
        sharedStorage: storage,
        changed: () => room.refreshes++,
        agents: () => room.agents,
        postMessage: (post) => {
          room.posted.push(post);
          return { id: `m-${room.posted.length}`, roomId: id, at: Date.now() };
        },
      });
    }
    const shared = storageOf();
    const context: PluginBackgroundContext = {
      workspaces: () => [],
      inWorkspace: () => {
        throw new Error("none");
      },
      rooms: () => [...contexts.values()].map((each) => each.room),
      inRoom: (roomId) => {
        const found = contexts.get(roomId);
        if (!found) throw new Error(`No room ${roomId}`);
        return found;
      },
      storage: shared,
    };
    return { context, rooms: made, roomContext: (id: string) => contexts.get(id)! };
  }

  const roomRoutine = (over: Partial<RoomRoutine> & { id: string }): RoomRoutine => ({
    id: over.id,
    name: over.name ?? "Daily standup",
    agents: over.agents ?? [{ id: "p1", name: "Builder" }],
    what: over.what ?? "Check failing builds and open PRs",
    outcome: over.outcome ?? "a short summary for the room",
    schedule: over.schedule ?? ({ kind: "weekdays", time: "09:00" } as Schedule),
    on: over.on ?? true,
    ...(over.until !== undefined && { until: over.until }),
  });

  test("posts on its last day and on none after it", () => {
    const fake = fakeRoomContext([{ id: "room-1", name: "Studio", routines: [roomRoutine({ id: "rr1", until: "2026-11-13" })], fired: { rr1: at(12, 9).getTime() } }]);
    expect(checkRooms(fake.context, at(13, 9))).toHaveLength(1);
    expect(checkRooms(fake.context, at(16, 9))).toEqual([]);
    expect(fake.rooms[0]!.posted).toHaveLength(1);
  });

  test("posts to the room tagging its agents when due, and finishes when all tagged agents answer", () => {
    const r = roomRoutine({ id: "rr1", agents: [{ id: "p1", name: "Builder" }, { id: "b1", name: "Coder (Mia)" }] });
    const fake = fakeRoomContext([{ id: "room-1", name: "Studio", routines: [r] }]);
    const started = checkRooms(fake.context, at(12, 9));
    expect(started).toHaveLength(1);
    expect(started[0]!.status).toBe("running");
    expect(started[0]!.messageId).toBe("m-1");
    expect(fake.rooms[0]!.posted).toEqual([{ text: roomPromptFor(r), tags: ["p1", "b1"] }]);
    expect(fake.rooms[0]!.posted[0]!.text).toStartWith("@Builder @Coder (Mia) Check failing builds");

    const ctx = fake.roomContext("room-1");
    tellRoomRunAnswered({ roomId: "room-1", messageId: "m-1", answerId: "a-1", agentId: "p1", ended: "finished", at: at(12, 9, 2).getTime() }, ctx);
    expect((fake.rooms[0]!.kept["runs"] as RoomRun[])[0]!.status).toBe("running");

    tellRoomRunAnswered({ roomId: "room-1", messageId: "m-1", answerId: "a-2", agentId: "b1", ended: "finished", at: at(12, 9, 3).getTime() }, ctx);
    expect((fake.rooms[0]!.kept["runs"] as RoomRun[])[0]!.status).toBe("finished");
    expect((fake.rooms[0]!.kept["runs"] as RoomRun[])[0]!.endedAt).toBe(at(12, 9, 3).getTime());
  });

  test("a plain room routine with no agents finishes immediately and posts plain text", () => {
    const r = roomRoutine({ id: "rr-plain", name: "Standup reminder", agents: [], what: "Time for standup everyone!" });
    const fake = fakeRoomContext([{ id: "room-1", name: "Studio", routines: [r] }]);
    const started = checkRooms(fake.context, at(12, 9));
    expect(started[0]!.status).toBe("finished");
    expect(fake.rooms[0]!.posted).toEqual([{ text: "Time for standup everyone!", tags: [] }]);
  });

  test("marks a room run failed with the agent's ending when an agent is away or fails", () => {
    const r = roomRoutine({ id: "rr-away", agents: [{ id: "b1", name: "Coder (Mia)" }] });
    const fake = fakeRoomContext([{ id: "room-1", name: "Studio", routines: [r] }]);
    checkRooms(fake.context, at(12, 9));
    tellRoomRunAnswered({ roomId: "room-1", messageId: "m-1", answerId: "a-1", agentId: "b1", ended: "away", at: at(12, 9, 1).getTime() }, fake.roomContext("room-1"));
    const run = (fake.rooms[0]!.kept["runs"] as RoomRun[])[0]!;
    expect(run.status).toBe("failed");
    expect(run.problem).toContain("Coder (Mia) was away");
  });

  test("flags a removed room agent and supports roomTab CRUD + runNow + skipNext", () => {
    setSystemTime(at(12, 8, 30));
    const fake = fakeRoomContext([{ id: "room-1", name: "Studio" }]);
    const ctx = fake.roomContext("room-1");

    const blank = host.roomTab!.action!({ kind: "new" }, ctx) as RoomRoutine;
    const saved = host.roomTab!.action!(
      { kind: "save", routine: { ...blank, name: "Triage", agents: [{ id: "p1", name: "Builder" }], what: "Triage bugs", outcome: "list" } },
      ctx,
    ) as ShownRoomRoutine;
    expect(saved.name).toBe("Triage");
    expect(saved.problem).toBeNull();

    const run = host.roomTab!.action!({ kind: "runNow", id: saved.id }, ctx) as RoomRun;
    expect(run.messageId).toBe("m-1");
    expect(run.status).toBe("running");

    // Skip next & undo skip
    const skippedSlot = host.roomTab!.action!({ kind: "skipNext", id: saved.id }, ctx);
    expect(skippedSlot).toBe(at(12, 9).getTime());
    host.roomTab!.action!({ kind: "dontSkip", id: saved.id }, ctx);

    // Removing the agent flags the routine in tab state
    fake.rooms[0]!.agents = [];
    const tabState = host.roomTab!.state(ctx) as { routines: ShownRoomRoutine[] };
    expect(tabState.routines[0]!.problem).toContain("Builder is no longer in this room");

    // Restart marks leftover running room runs as stopped
    watchWorkspaces(fake.context);
    expect((fake.rooms[0]!.kept["runs"] as RoomRun[])[0]!.status).toBe("stopped");
    setSystemTime();
  });
});
