import type {
  CanvasHost,
  CanvasPluginStorage,
  CanvasToolContext,
  PluginActivityEvent,
  PluginBackgroundContext,
  PluginRoomAgent,
  PluginRoomAnswerEnd,
  PluginRoomAnswerEvent,
  RoomTabContext,
  StartedConversation,
  WorkspaceTabContext,
} from "./mirador/api.ts";
import { MONTHS_ABBREVIATED, UnusableSchedule, clockWords, describeSchedule, dueSlot, isLastDay, lastDayEnds, nextSlot, runTitle, slotsBetween, type Schedule } from "./schedule.ts";
import { applyWorkspaceRoutinesImport, exportWorkspaceRoutines, planWorkspaceRoutinesImport } from "./transfer.ts";

/** A model or effort the profile's agent offered, kept with its name for the tab to show. */
export interface Offered {
  id: string;
  name: string;
}

/**
 * Which of a routine's runs come into the workspace's list: every one, as before 0.6.0; or, keeping its runs in a sidebar
 * fold of their own, those that failed; or those that met its goal, failed, or said nothing of the goal.
 */
export type RunsInList = "every" | "failed" | "goal";

/** What a run's agent said of its routine's goal. */
export interface Verdict {
  met: boolean;
  summary: string;
}

/** What a run left for its routine's next run, which starts with it, and the run that left it. */
export interface Note {
  text: string;
  /** The title of the run that left it, such as "Morning triage · 15 Dec". */
  from: string;
  at: number;
}

/** A job a workspace runs on its own: what to do, what should come of it, and when. */
export interface Routine {
  id: string;
  name: string;
  /** The profile the run's conversation starts on: its id, which a rename keeps, and its name, to tell it by once it's deleted. */
  profile: { id: string; name: string };
  /** The model the run's conversation starts on; none, or null, for the profile's own. */
  model?: Offered | null;
  /** The effort the run's conversation starts on; none, or null, for the profile's own. */
  effort?: Offered | null;
  /** What the agent is asked to do. */
  what: string;
  /** What the user wants to be able to see when the run ends. */
  outcome: string;
  schedule: Schedule;
  on: boolean;
  /** The last day it runs, YYYY-MM-DD; none, or null, for no end. */
  until?: string | null;
  /** Which of its runs come into the list; none for every run. */
  runsInList?: RunsInList;
  /** What has to be true for a run to come into the list, under `runsInList` "goal". */
  goal?: string;
}

/** One run of a routine, kept so the tab can say what happened while the user was away. */
export interface Run {
  routineId: string;
  routineName: string;
  /** The slot it ran for, as milliseconds since the epoch. */
  slot: number;
  startedAt: number;
  conversationId: string;
  title: string;
  status: "running" | "finished" | "failed" | "stopped";
  /** When its conversation's turn ended, or it couldn't start; null while it works, and for a run Mirador's restart cut short. */
  endedAt: number | null;
  /** Why it couldn't start, on a run that failed to. */
  problem?: string;
  /** Only on a run started in its routine's sidebar fold: which runs the fold lets into the list. */
  inFold?: Exclude<RunsInList, "every">;
  /** What its agent said of the routine's goal, once it did. */
  verdict?: Verdict;
  /** Brought up from its routine's fold into the list. */
  broughtUp?: true;
}

/** A routine scheduled in a room: posts to the room timeline, optionally tagging one or more of the room's agents. */
export interface RoomRoutine {
  id: string;
  name: string;
  /** The room agents this routine tags, each kept by id and last-known name; empty posts a plain scheduled message. */
  agents: { id: string; name: string }[];
  /** What the agent should do, or the message to post when no agent is tagged. */
  what: string;
  /** What the room should see when the run ends (used when tagging agent(s)). */
  outcome: string;
  schedule: Schedule;
  on: boolean;
  /** The last day it runs, YYYY-MM-DD; none, or null, for no end. */
  until?: string | null;
}

/** One run of a room routine, linked to the message it posted in the room. */
export interface RoomRun {
  routineId: string;
  routineName: string;
  slot: number;
  startedAt: number;
  messageId: string;
  title: string;
  status: "running" | "finished" | "failed" | "stopped";
  endedAt: number | null;
  problem?: string;
  taggedAgents?: string[];
  answers?: Record<string, PluginRoomAnswerEnd>;
}

/** A room routine as the room tab sees it. */
export interface ShownRoomRoutine extends RoomRoutine {
  words: string;
  nextRun: string | null;
  nextRunAt: number | null;
  upcoming: number[];
  skipped: number | null;
  problem: string | null;
  endsAt: number | null;
}

/** A routine as the tab sees it: with what its schedule says, when it next runs, and its slots in the coming week. */
export interface ShownRoutine extends Routine {
  words: string;
  nextRun: string | null;
  nextRunAt: number | null;
  /** Its slots in the coming week, at most UPCOMING_SHOWN of them, as milliseconds since the epoch. */
  upcoming: number[];
  /** The slot the user chose not to run, as milliseconds since the epoch; `nextRunAt` is the one after it. */
  skipped: number | null;
  problem: string | null;
  /** The last moment of its last day, as milliseconds since the epoch; null for no end. */
  endsAt: number | null;
}

/** How often the clock is looked at again. A timer's wait can stop counting while the computer sleeps, so this is short. */
const CHECK_EVERY_MS = 30_000;
/** Enough for the tab's week to show the days before today, for a routine that runs every few hours. */
const RUNS_KEPT = 100;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const UPCOMING_SHOWN = 200;

/** A routine as saved before 0.4.0, naming its profile. */
type NamingItsProfile = Omit<Routine, "profile"> & { profile: string };

/**
 * The routines, each kept with its profile's name as it is now, so one whose profile is later deleted names it as the user
 * last knew it. One saved before 0.4.0 names its profile, and takes the id of the profile with that name.
 */
function routinesIn(context: WorkspaceTabContext): Routine[] {
  const saved = (context.storage.get("routines") ?? []) as (Routine | NamingItsProfile)[];
  const routines = saved.map((routine) => ({ ...routine, profile: profileNow(context, routine.profile) }));
  if (routines.some((routine, index) => JSON.stringify(routine.profile) !== JSON.stringify(saved[index]!.profile))) saveRoutines(context, routines);
  return routines;
}

function profileNow(context: WorkspaceTabContext, kept: Routine["profile"] | string): Routine["profile"] {
  const named = typeof kept === "string";
  const wantedName = (named ? kept : kept.name).trim().toLowerCase();
  const profile = context.profiles().find((each) =>
    named || kept.id === "" ? wantedName !== "" && each.name.toLowerCase() === wantedName : each.id === kept.id,
  );
  if (profile) return { id: profile.id, name: profile.name };
  return named ? { id: "", name: kept } : kept;
}

/** The profile a routine runs on, as Mirador has it now; none once it's deleted. */
const profileOf = (context: WorkspaceTabContext, routine: Routine) => context.profiles().find(({ id }) => id === routine.profile.id);

const profileGone = (routine: Routine) => `the profile it runs on${routine.profile.name ? `, ${routine.profile.name},` : ""} is gone; edit it to choose another`;

const runsIn = (context: { storage: CanvasPluginStorage }) => (context.storage.get("runs") ?? []) as Run[];
const firedIn = (context: { storage: CanvasPluginStorage }) => (context.storage.get("fired") ?? {}) as Record<string, number>;
/** Each routine's slot that won't run, kept apart from the routine so the editor's Save leaves it be. */
const skipsIn = (context: { storage: CanvasPluginStorage }) => (context.storage.get("skipped") ?? {}) as Record<string, number>;
/** Each routine's newest note, kept apart from its runs so neither trimming the runs nor a run that left none loses it. */
const notesIn = (context: { storage: CanvasPluginStorage }) => (context.storage.get("notes") ?? {}) as Record<string, Note>;

const saveRoutines = (context: { storage: CanvasPluginStorage }, routines: Routine[]) => context.storage.set("routines", routines);
const saveRuns = (context: { storage: CanvasPluginStorage }, runs: Run[]) => context.storage.set("runs", runs.slice(-RUNS_KEPT));

function setSkip(context: { storage: CanvasPluginStorage }, routineId: string, slot: number | null) {
  const { [routineId]: _, ...others } = skipsIn(context);
  context.storage.set("skipped", slot === null ? others : { ...others, [routineId]: slot });
}

function setNote(context: { storage: CanvasPluginStorage }, routineId: string, note: Note | null) {
  const { [routineId]: _, ...others } = notesIn(context);
  context.storage.set("notes", note === null ? others : { ...others, [routineId]: note });
}

/** The canvas tool a run's agent reports on its routine's goal with. */
export const GOAL_TOOL = "routine_goal";
/** The canvas tool a run's agent leaves a note for its routine's next run with. */
export const NOTE_TOOL = "routine_note";
/** Every next run's first message carries the note, so it stays short. */
export const NOTE_MOST_CHARACTERS = 4000;

/**
 * What the run hears of the runs before it: the note the last one that left one left, which is all it needs, so it
 * doesn't go digging for earlier runs in Mirador's own files.
 */
function handedOver(note: Note | undefined) {
  const lookNowhereElse = "Don't look for earlier runs in Mirador's files or its database.";
  if (!note) return `No earlier run of this routine left a note. ${lookNowhereElse}`;
  const quoted = note.text.split("\n").map((line) => `> ${line}`).join("\n");
  return `The routine's run "${note.from}" left this note for the next one:\n\n${quoted}\n\nThis note is how its runs hand over. ${lookNowhereElse}`;
}

const askedForANote = (note: Note | undefined, alsoReportsAGoal: boolean) =>
  `${alsoReportsAGoal ? "Also before" : "Before"} you end, call the canvas tool ${NOTE_TOOL} through use_tool, with text: a note for the routine's next run, in at most ${NOTE_MOST_CHARACTERS} characters, saying what you found and what it should compare with or pick up.${note ? " It replaces the previous run's note above, so carry over what still matters from it." : ""}`;

/**
 * The message the run's conversation starts on: the work, what should come of it, the previous run's note, and the goal
 * to report on and the note to leave, under one.
 */
export function promptFor(routine: Routine, note?: Note) {
  const ending = `This is a scheduled run of the routine "${routine.name}". End with ${routine.outcome.trim() || "a short page saying what you found"}.`;
  const reportsAGoal = routine.runsInList === "goal";
  const goal = reportsAGoal
    ? `\n\nThe routine's goal: ${routine.goal?.trim()}\nBefore you end, call the canvas tool ${GOAL_TOOL} through use_tool, with met: true if the goal is met and false if it isn't, and a one-line summary of why.`
    : "";
  return `${routine.what}\n\n---\n${ending}\n\n${handedOver(note)}${goal}\n\n${askedForANote(note, reportsAGoal)}`;
}

/** The message a room routine posts to the room timeline: tagging its agents, or plain text when tagging none. */
export const roomPromptFor = (routine: RoomRoutine) => {
  const what = routine.what.trim();
  if (routine.agents.length === 0) return what;
  const prefix = routine.agents.map(({ name }) => `@${name}`).join(" ");
  const title = routine.name.trim() || "Untitled routine";
  return `${prefix} ${what}\n\n---\nThis is a scheduled run of the routine "${title}". End with ${routine.outcome.trim() || "a short summary of what you found"}.`;
};

const slotWords = (slot: Date | null) => (slot === null ? null : `${slot.getDate()} ${MONTHS_ABBREVIATED[slot.getMonth()]} · ${clockWords(slot)}`);

/** The first slot after `after` that will run, stepping over the skipped one. */
function nextRunAfter(schedule: Schedule, after: Date, skipped: number | null): Date | null {
  const next = nextSlot(schedule, after);
  return next !== null && next.getTime() === skipped ? nextSlot(schedule, next) : next;
}

type Shown = { words: string; nextRun: string | null; nextRunAt: number | null; upcoming: number[]; skipped: number | null; problem: string | null; endsAt: number | null };

/** A routine whose schedule can't be read says so, and holds nothing else up; one with a last day shows no slot after it. */
function showRoutine<T extends { name: string; schedule: Schedule; until?: string | null }>(routine: T, skipped: number | null = null): T & Shown {
  const words = describeSchedule(routine.schedule);
  const now = new Date();
  const endsAt = lastDayEnds(routine.until);
  const beforeTheEnd = (slot: Date | null) => (slot !== null && (endsAt === null || slot.getTime() <= endsAt) ? slot : null);
  try {
    const upcoming = slotsBetween(routine.schedule, now, new Date(now.getTime() + WEEK_MS), UPCOMING_SHOWN).filter(beforeTheEnd);
    const next = beforeTheEnd(upcoming.find((slot) => slot.getTime() !== skipped) ?? nextRunAfter(routine.schedule, now, skipped));
    return {
      ...routine,
      words,
      nextRun: slotWords(next),
      nextRunAt: next?.getTime() ?? null,
      upcoming: upcoming.map((slot) => slot.getTime()),
      skipped,
      problem: null,
      endsAt,
    };
  } catch (error) {
    return { ...routine, words, nextRun: null, nextRunAt: null, upcoming: [], skipped: null, problem: error instanceof Error ? error.message : String(error), endsAt };
  }
}

/** Its last day is over, so it runs no more, whatever came of its runs. */
const hasEnded = (routine: { until?: string | null }, now: Date) => {
  const endsAt = lastDayEnds(routine.until);
  return endsAt !== null && now.getTime() > endsAt;
};

/** The slot this routine is due for now, or null when it isn't, its last day is over, or its schedule can't be read. */
function dueSlotFor(routine: Pick<Routine, "name" | "schedule" | "until">, lastFired: number | null, now: Date): Date | null {
  if (hasEnded(routine, now)) return null;
  try {
    return dueSlot(routine.schedule, lastFired === null ? null : new Date(lastFired), now);
  } catch (error) {
    if (!(error instanceof UnusableSchedule)) console.error(`the routine "${routine.name}" has a schedule that can't be read:`, error);
    return null;
  }
}

/** The slot Skip next steps over: one that came due but hasn't started yet, else the next one. */
function slotToSkip(routine: Pick<Routine, "name" | "schedule">, lastFired: number | null, now: Date): Date | null {
  try {
    return dueSlotFor(routine, lastFired, now) ?? nextSlot(routine.schedule, now);
  } catch {
    return null;
  }
}

/**
 * Whether the due slot is the one the user skipped. A skip whose slot has come, or that the Mac slept past, is used up
 * either way.
 */
function skipsSlot(workspace: { storage: CanvasPluginStorage }, routine: { id: string }, slot: Date): boolean {
  const skipped = skipsIn(workspace)[routine.id];
  if (skipped === undefined || skipped > slot.getTime()) return false;
  setSkip(workspace, routine.id, null);
  return skipped === slot.getTime();
}

/** Marks the slots that passed as run, so a routine switched on or given a new schedule starts from now, not with a catch-up. */
function startFromNow(context: { storage: CanvasPluginStorage }, routine: Pick<Routine, "id" | "name" | "schedule" | "until">) {
  const fired = firedIn(context);
  const passed = dueSlotFor(routine, fired[routine.id] ?? null, new Date());
  if (passed !== null) context.storage.set("fired", { ...fired, [routine.id]: passed.getTime() });
}

/** Drops a skip whose slot passed without coming due, as a routine's first slot does when the Mac slept through it. */
function dropPassedSkip(workspace: { storage: CanvasPluginStorage }, routine: { id: string }, now: Date): boolean {
  const skipped = skipsIn(workspace)[routine.id];
  if (skipped === undefined || skipped > now.getTime()) return false;
  setSkip(workspace, routine.id, null);
  return true;
}

/**
 * The workspaces shown at Mirador's start, so the activity hook can find the workspace a run's conversation belongs to.
 * Mirador calls `background` before any conversation a routine started can end.
 */
let opened: PluginBackgroundContext | null = null;

const contexts = () => (opened === null ? [] : opened.workspaces().map(({ id }) => opened!.inWorkspace(id)));

/** Which runs a routine's fold lets into the list; null for a routine whose runs all go into the list. */
const foldRuleOf = ({ runsInList = "every" }: Routine) => (runsInList === "every" ? null : runsInList);

/** Starts one routine's conversation in its workspace, and returns the run to keep, saying why it couldn't start. */
async function startRun(context: WorkspaceTabContext, routine: Routine, slot: Date): Promise<Run> {
  const begun = { routineId: routine.id, routineName: routine.name, slot: slot.getTime(), startedAt: Date.now(), title: runTitle(routine.name, slot) };
  const failed = (problem: string): Run => {
    console.error(`the routine "${routine.name}" couldn't start: ${problem}`);
    return { ...begun, conversationId: "", status: "failed", endedAt: Date.now(), problem };
  };
  if (!profileOf(context, routine)) return failed(profileGone(routine));
  const inFold = foldRuleOf(routine);
  try {
    const started: StartedConversation = await context.startConversation({
      profileId: routine.profile.id,
      prompt: promptFor(routine, notesIn(context)[routine.id]),
      title: begun.title,
      model: routine.model?.id,
      effort: routine.effort?.id,
      ...(inFold && { fold: { key: routine.id, name: routine.name.trim() || "Untitled routine" } }),
    });
    return { ...begun, conversationId: started.id, status: "running", endedAt: null, ...(inFold && { inFold }) };
  } catch (error) {
    return failed(error instanceof Error ? error.message : String(error));
  }
}

/**
 * Every workspace's and enabled room's due routines. Each slot is saved before running, so a Mirador that restarts
 * mid-run doesn't start the same slot again.
 */
export async function checkAll(context: PluginBackgroundContext, now = new Date()): Promise<Run[]> {
  const started: Run[] = [];
  for (const { id } of context.workspaces()) {
    const workspace = context.inWorkspace(id);
    let changedHere = false;
    for (const routine of routinesIn(workspace)) {
      if (!routine.on) continue;
      const slot = dueSlotFor(routine, firedIn(workspace)[routine.id] ?? null, now);
      if (!slot) {
        if (dropPassedSkip(workspace, routine, now)) changedHere = true;
        continue;
      }
      workspace.storage.set("fired", { ...firedIn(workspace), [routine.id]: slot.getTime() });
      changedHere = true;
      if (skipsSlot(workspace, routine, slot)) continue;
      const run = await startRun(workspace, routine, slot);
      saveRuns(workspace, [...runsIn(workspace), run]);
      started.push(run);
    }
    if (changedHere) workspace.changed();
  }
  checkRooms(context, now);
  return started;
}

const roomRunsIn = (context: RoomTabContext) => (context.storage.get("runs") ?? []) as RoomRun[];
const saveRoomRoutines = (context: RoomTabContext, routines: RoomRoutine[]) => context.storage.set("routines", routines);
const saveRoomRuns = (context: RoomTabContext, runs: RoomRun[]) => context.storage.set("runs", runs.slice(-RUNS_KEPT));

function roomRoutinesIn(context: RoomTabContext): RoomRoutine[] {
  const saved = (context.storage.get("routines") ?? []) as RoomRoutine[];
  const available = context.agents();
  const routines = saved.map((routine) => ({
    ...routine,
    agents: (routine.agents ?? []).map((kept) => {
      const live = available.find(({ id }) => id === kept.id);
      return live ? { id: live.id, name: live.name } : kept;
    }),
  }));
  if (JSON.stringify(routines) !== JSON.stringify(saved)) saveRoomRoutines(context, routines);
  return routines;
}

function missingRoomAgents(context: RoomTabContext, routine: RoomRoutine): { id: string; name: string }[] {
  const available = new Set(context.agents().map(({ id }) => id));
  return routine.agents.filter(({ id }) => !available.has(id));
}

function agentsGone(missing: { id: string; name: string }[]): string {
  const names = missing.map(({ name }) => name || "an agent").join(", ");
  return missing.length === 1
    ? `${names} is no longer in this room; edit the routine to choose another`
    : `${names} are no longer in this room; edit the routine to choose others`;
}

function startRoomRun(context: RoomTabContext, routine: RoomRoutine, slot: Date): RoomRun {
  const begun = { routineId: routine.id, routineName: routine.name, slot: slot.getTime(), startedAt: Date.now(), title: runTitle(routine.name, slot) };
  const failed = (problem: string): RoomRun => {
    console.error(`the room routine "${routine.name}" couldn't start: ${problem}`);
    return { ...begun, messageId: "", status: "failed", endedAt: Date.now(), problem };
  };
  if (!routine.what.trim()) return failed("write what the routine should post or ask");
  const missing = missingRoomAgents(context, routine);
  if (missing.length > 0) return failed(agentsGone(missing));
  const liveById = new Map<string, PluginRoomAgent>(context.agents().map((agent) => [agent.id, agent]));
  const refreshed: RoomRoutine = {
    ...routine,
    agents: routine.agents.map(({ id, name }) => ({ id, name: liveById.get(id)?.name ?? name })),
  };
  try {
    const tags = refreshed.agents.map(({ id }) => id);
    const posted = context.postMessage({ text: roomPromptFor(refreshed), tags });
    if (tags.length === 0) return { ...begun, messageId: posted.id, status: "finished", endedAt: posted.at };
    return { ...begun, messageId: posted.id, status: "running", endedAt: null, taggedAgents: tags, answers: {} };
  } catch (error) {
    return failed(error instanceof Error ? error.message : String(error));
  }
}

/** Every enabled room's due routines, each posted to the room timeline. */
export function checkRooms(context: PluginBackgroundContext, now = new Date()): RoomRun[] {
  if (!context.rooms || !context.inRoom) return [];
  const started: RoomRun[] = [];
  for (const { id } of context.rooms()) {
    const room = context.inRoom(id);
    let changedHere = false;
    for (const routine of roomRoutinesIn(room)) {
      if (!routine.on) continue;
      const slot = dueSlotFor(routine, firedIn(room)[routine.id] ?? null, now);
      if (!slot) {
        if (dropPassedSkip(room, routine, now)) changedHere = true;
        continue;
      }
      room.storage.set("fired", { ...firedIn(room), [routine.id]: slot.getTime() });
      changedHere = true;
      if (skipsSlot(room, routine, slot)) continue;
      const run = startRoomRun(room, routine, slot);
      saveRoomRuns(room, [...roomRunsIn(room), run]);
      started.push(run);
    }
    if (changedHere) room.changed();
  }
  return started;
}

const ANSWER_PROBLEM: Record<Exclude<PluginRoomAnswerEnd, "finished">, string> = {
  stopped: "stopped",
  failed: "failed",
  declined: "was declined",
  away: "was away",
  refused: "refused the task",
  "taken-out": "was taken out of the room",
};

/** Updates a room routine run once its tagged agent(s) post their answer(s) in the room. */
export function tellRoomRunAnswered(event: PluginRoomAnswerEvent, context: RoomTabContext) {
  const runs = roomRunsIn(context);
  if (!runs.some((run) => run.messageId === event.messageId && run.status === "running")) return;
  const agentNames = new Map(context.agents().map(({ id, name }) => [id, name]));
  const updated = runs.map((run): RoomRun => {
    if (run.messageId !== event.messageId || run.status !== "running") return run;
    const answers = { ...(run.answers ?? {}), [event.agentId]: event.ended };
    const expected = run.taggedAgents && run.taggedAgents.length > 0 ? run.taggedAgents : [event.agentId];
    if (!expected.every((agentId) => agentId in answers)) return { ...run, answers };
    const endings = expected.map((agentId) => ({ agentId, ended: answers[agentId]! }));
    const notFinished = endings.filter(({ ended }) => ended !== "finished");
    if (notFinished.length === 0) return { ...run, answers, status: "finished", endedAt: event.at };
    const allStopped = notFinished.every(({ ended }) => ended === "stopped");
    const problem = notFinished
      .map(({ agentId, ended }) => `${agentNames.get(agentId) ?? "Agent"} ${ANSWER_PROBLEM[ended as Exclude<PluginRoomAnswerEnd, "finished">]}`)
      .join("; ");
    return { ...run, answers, status: allStopped ? "stopped" : "failed", endedAt: event.at, ...(allStopped ? {} : { problem }) };
  });
  saveRoomRuns(context, updated);
  context.changed();
}

/** The workspace whose routine started the conversation, and the run it started; none for a conversation no routine started. */
function runOf(conversationId: string): { workspace: WorkspaceTabContext; runs: Run[]; run: Run } | null {
  for (const workspace of contexts()) {
    const runs = runsIn(workspace);
    const run = runs.find((each) => each.conversationId === conversationId && conversationId !== "");
    if (run) return { workspace, runs, run };
  }
  return null;
}

/**
 * Whether a run kept in its routine's fold comes into the list once its turn ended: one that failed always, and under a
 * goal one that met it or said nothing of it. One the user stopped stays, as they know of it.
 */
export function comesUp({ inFold, status, verdict, broughtUp }: Run): boolean {
  if (!inFold || broughtUp) return false;
  if (status === "failed") return true;
  return inFold === "goal" && status === "finished" && (verdict === undefined || verdict.met);
}

/** The run whose conversation ended takes its status, so the tab says what came of it, and comes up into the list if it should. */
function tellRunEnded(event: PluginActivityEvent) {
  if (event.kind !== "turn-ended") return;
  const found = runOf(event.conversationId);
  if (!found || found.run.status !== "running") return;
  const { workspace, runs, run } = found;
  const ended: Run = { ...run, status: event.ended, endedAt: event.at };
  const bringsUp = comesUp(ended);
  saveRuns(workspace, runs.map((each) => (each === run ? { ...ended, ...(bringsUp && { broughtUp: true as const }) } : each)));
  if (bringsUp) bringUp(workspace, ended);
  workspace.changed();
}

function bringUp(workspace: WorkspaceTabContext, run: Run) {
  try {
    workspace.bringUp(run.conversationId);
  } catch (error) {
    console.error(`the routine "${run.routineName}" couldn't bring its run up into the list:`, error);
  }
}

/** Keeps what a run's agent said of its routine's goal, for the tab and for whether the run comes into the list. */
export function reportGoal(input: unknown, { conversationId }: Pick<CanvasToolContext, "conversationId">): string {
  const { met, summary } = input as Verdict;
  const found = runOf(conversationId);
  if (!found) throw new Error("This conversation isn't a routine's run, so it has no goal to report on.");
  const { workspace, runs, run } = found;
  saveRuns(workspace, runs.map((each) => (each === run ? { ...each, verdict: { met, summary: summary.trim() } } : each)));
  workspace.changed();
  return met ? "Noted: the goal is met." : "Noted: the goal isn't met.";
}

/** The routine's run that started its conversation last: runs are kept in the order their conversations started. */
const newestRunOf = (runs: Run[], routineId: string) => runs.filter((each) => each.routineId === routineId && each.conversationId !== "").at(-1)!;

/**
 * Keeps a run's note for its routine's next run, in place of the one before. Only the routine's newest run hands over,
 * so an older run, asked something later or still at work when a newer one ended, doesn't put its older news back.
 */
export function leaveNote(input: unknown, { conversationId }: Pick<CanvasToolContext, "conversationId">): string {
  const found = runOf(conversationId);
  if (!found) throw new Error("This conversation isn't a routine's run, so no later run would read a note.");
  const { workspace, runs, run } = found;
  if (!routinesIn(workspace).some(({ id }) => id === run.routineId)) throw new Error("This run's routine was deleted, so no later run would read a note.");
  const { text } = input as { text: unknown };
  const note = typeof text === "string" ? text.trim() : "";
  if (note === "") throw new Error("Write what the routine's next run should know.");
  if (note.length > NOTE_MOST_CHARACTERS) throw new Error(`Keep the note to ${NOTE_MOST_CHARACTERS} characters; this one has ${note.length}.`);
  const newest = newestRunOf(runs, run.routineId);
  if (newest.conversationId !== run.conversationId) return `Not kept: the routine's newer run "${newest.title}" has started since, and its note is the one the next run gets.`;
  setNote(workspace, run.routineId, { text: note, from: run.title, at: Date.now() });
  return "Noted: the routine's next run starts with this note.";
}

/**
 * What the plugin watches: the workspaces Mirador has open, remembered so a run's conversation ending can be placed in
 * its workspace. Runs left working when Mirador stopped ended as stopped: nothing is running them.
 */
export function watchWorkspaces(context: PluginBackgroundContext) {
  opened = context;
  for (const { id } of context.workspaces()) {
    const workspace = context.inWorkspace(id);
    const runs = runsIn(workspace);
    if (!runs.some((run) => run.status === "running")) continue;
    saveRuns(workspace, runs.map((run) => (run.status === "running" ? { ...run, status: "stopped", endedAt: null } : run)));
    workspace.changed();
  }
  if (context.rooms && context.inRoom) {
    for (const { id } of context.rooms()) {
      const room = context.inRoom(id);
      const runs = roomRunsIn(room);
      if (!runs.some((run) => run.status === "running")) continue;
      saveRoomRuns(room, runs.map((run) => (run.status === "running" ? { ...run, status: "stopped", endedAt: null } : run)));
      room.changed();
    }
  }
}

/** A routine as the tab shows it, with a problem once its profile is gone. */
function shownIn(context: WorkspaceTabContext, routine: Routine): ShownRoutine {
  const shown = showRoutine(routine, skipsIn(context)[routine.id] ?? null);
  return profileOf(context, routine) ? shown : { ...shown, problem: shown.problem ?? profileGone(routine) };
}

const tabState = (context: WorkspaceTabContext) => ({
  workspace: context.workspace.name,
  routines: routinesIn(context).map((routine) => shownIn(context, routine)),
  runs: runsIn(context).slice().reverse(),
  profiles: context.profiles().map(({ id, name, agent, model, effort }) => ({ id, name, agent, model: model?.name ?? null, modelId: model?.id ?? null, effort })),
});

const blankRoutine = (): Routine => ({
  id: crypto.randomUUID(),
  name: "",
  profile: { id: "", name: "" },
  model: null,
  effort: null,
  what: "",
  outcome: "",
  schedule: { kind: "weekdays", time: "09:00" },
  on: true,
  until: null,
  runsInList: "every",
  goal: "",
});

type TabAction =
  | { kind: "new" }
  | { kind: "describe"; schedule: Schedule }
  | { kind: "save"; routine: Routine }
  | { kind: "delete"; id: string }
  | { kind: "toggle"; id: string }
  | { kind: "runNow"; id: string }
  | { kind: "skipNext"; id: string }
  | { kind: "dontSkip"; id: string }
  | { kind: "choices"; profileId: string };

/** The routine as the editor sent it back, without what the tab showed beside it. */
function ownFields({ id, name, profile, model, effort, what, outcome, schedule, on, until, runsInList = "every", goal = "" }: Routine): Routine {
  const lastDay = lastDayOf(until);
  return {
    id,
    name,
    profile,
    model,
    effort,
    what,
    outcome,
    schedule,
    on,
    ...(lastDay && { until: lastDay }),
    ...(runsInList !== "every" && { runsInList }),
    ...(runsInList === "goal" && { goal: goal.trim() }),
  };
}

/** A last day as the editor sent it: none for an empty field; throws for one that isn't a day. */
function lastDayOf(until: string | null | undefined): string | null {
  if (!until) return null;
  if (!isLastDay(until)) throw new Error("Give the last day it runs as a date, or leave it empty.");
  return until;
}

const RUNS_IN_LIST: RunsInList[] = ["every", "failed", "goal"];

/** Throws, saying what to change, for a choice of runs in the list that can't work. */
function checkRunsInList({ runsInList = "every", goal = "" }: Routine) {
  if (!RUNS_IN_LIST.includes(runsInList)) throw new Error(`Choose which runs come into the list: ${RUNS_IN_LIST.join(", ")}.`);
  if (runsInList === "goal" && goal.trim() === "") throw new Error("Write the goal a run has to meet to come into the list.");
}

const sameSchedule = (one: Schedule, other: Schedule) => JSON.stringify(one) === JSON.stringify(other);

/** It had run its last day, so a later last day starts it from now, as switching it back on does, with no catch-up run. */
const endedBefore = (before: { until?: string | null } | undefined) => before !== undefined && hasEnded(before, new Date());

function routineIn(context: WorkspaceTabContext, id: string): Routine {
  const routine = routinesIn(context).find((each) => each.id === id);
  if (!routine) throw new Error("That routine is not in this workspace any more.");
  return routine;
}

const tabAction = {
  state: tabState,
  action(action: unknown, context: WorkspaceTabContext) {
    const asked = action as TabAction;
    switch (asked.kind) {
      case "new":
        return blankRoutine();
      case "describe":
        return showRoutine({ ...blankRoutine(), schedule: asked.schedule });
      case "save": {
        const profile = profileOf(context, asked.routine);
        if (!profile) throw new Error("Choose a profile for it to run on.");
        checkRunsInList(asked.routine);
        const routine = ownFields({ ...asked.routine, profile: { id: profile.id, name: profile.name } });
        const routines = routinesIn(context);
        const before = routines.find((each) => each.id === routine.id);
        const rescheduled = before !== undefined && !sameSchedule(before.schedule, routine.schedule);
        if (rescheduled) setSkip(context, routine.id, null);
        if (routine.on && (rescheduled || before?.on === false || endedBefore(before))) startFromNow(context, routine);
        saveRoutines(context, before ? routines.map((each) => (each.id === routine.id ? routine : each)) : [routine, ...routines]);
        context.changed();
        return shownIn(context, routine);
      }
      case "delete":
        saveRoutines(context, routinesIn(context).filter((each) => each.id !== asked.id));
        setSkip(context, asked.id, null);
        setNote(context, asked.id, null);
        context.changed();
        return null;
      case "toggle": {
        const switchedOn = routinesIn(context).find((each) => each.id === asked.id && !each.on);
        if (switchedOn) startFromNow(context, switchedOn);
        saveRoutines(context, routinesIn(context).map((each) => (each.id === asked.id ? { ...each, on: !each.on } : each)));
        setSkip(context, asked.id, null);
        context.changed();
        return null;
      }
      case "skipNext": {
        const slot = slotToSkip(routineIn(context, asked.id), firedIn(context)[asked.id] ?? null, new Date());
        if (slot === null) return null;
        setSkip(context, asked.id, slot.getTime());
        context.changed();
        return slot.getTime();
      }
      case "dontSkip":
        setSkip(context, asked.id, null);
        context.changed();
        return null;
      case "runNow": {
        const routine = routineIn(context, asked.id);
        return startRun(context, routine, new Date()).then((run) => {
          saveRuns(context, [...runsIn(context), run]);
          context.changed();
          return run;
        });
      }
      case "choices":
        return context.profileChoices(asked.profileId);
    }
  },
};

const blankRoomRoutine = (): RoomRoutine => ({
  id: crypto.randomUUID(),
  name: "",
  agents: [],
  what: "",
  outcome: "",
  schedule: { kind: "weekdays", time: "09:00" },
  on: true,
  until: null,
});

function shownRoomIn(context: RoomTabContext, routine: RoomRoutine): ShownRoomRoutine {
  const shown = showRoutine(routine, skipsIn(context)[routine.id] ?? null);
  const missing = missingRoomAgents(context, routine);
  return missing.length === 0 ? shown : { ...shown, problem: shown.problem ?? agentsGone(missing) };
}

const roomTabState = (context: RoomTabContext) => ({
  kind: "room" as const,
  room: context.room.name,
  routines: roomRoutinesIn(context).map((routine) => shownRoomIn(context, routine)),
  runs: roomRunsIn(context).slice().reverse(),
  agents: context.agents(),
});

type RoomTabAction =
  | { kind: "new" }
  | { kind: "describe"; schedule: Schedule }
  | { kind: "save"; routine: RoomRoutine }
  | { kind: "delete"; id: string }
  | { kind: "toggle"; id: string }
  | { kind: "runNow"; id: string }
  | { kind: "skipNext"; id: string }
  | { kind: "dontSkip"; id: string };

function ownRoomFields({ id, name, agents, what, outcome, schedule, on, until }: RoomRoutine): RoomRoutine {
  const lastDay = lastDayOf(until);
  return { id, name, agents, what, outcome, schedule, on, ...(lastDay && { until: lastDay }) };
}

function roomRoutineIn(context: RoomTabContext, id: string): RoomRoutine {
  const routine = roomRoutinesIn(context).find((each) => each.id === id);
  if (!routine) throw new Error("That routine is not in this room any more.");
  return routine;
}

const roomTabAction = {
  state: roomTabState,
  action(action: unknown, context: RoomTabContext) {
    const asked = action as RoomTabAction;
    switch (asked.kind) {
      case "new":
        return blankRoomRoutine();
      case "describe":
        return showRoutine({ ...blankRoomRoutine(), schedule: asked.schedule });
      case "save": {
        if (!asked.routine.what.trim()) throw new Error("Write what the routine should post or ask.");
        const available = new Map(context.agents().map((agent) => [agent.id, agent]));
        const chosenAgents = (asked.routine.agents ?? []).map(({ id }) => {
          const found = available.get(id);
          if (!found) throw new Error("One of the chosen agents is no longer in this room.");
          return { id: found.id, name: found.name };
        });
        const routine = ownRoomFields({ ...asked.routine, agents: chosenAgents });
        const routines = roomRoutinesIn(context);
        const before = routines.find((each) => each.id === routine.id);
        const rescheduled = before !== undefined && !sameSchedule(before.schedule, routine.schedule);
        if (rescheduled) setSkip(context, routine.id, null);
        if (routine.on && (rescheduled || before?.on === false || endedBefore(before))) startFromNow(context, routine);
        saveRoomRoutines(context, before ? routines.map((each) => (each.id === routine.id ? routine : each)) : [routine, ...routines]);
        context.changed();
        return shownRoomIn(context, routine);
      }
      case "delete":
        saveRoomRoutines(context, roomRoutinesIn(context).filter((each) => each.id !== asked.id));
        setSkip(context, asked.id, null);
        context.changed();
        return null;
      case "toggle": {
        const switchedOn = roomRoutinesIn(context).find((each) => each.id === asked.id && !each.on);
        if (switchedOn) startFromNow(context, switchedOn);
        saveRoomRoutines(context, roomRoutinesIn(context).map((each) => (each.id === asked.id ? { ...each, on: !each.on } : each)));
        setSkip(context, asked.id, null);
        context.changed();
        return null;
      }
      case "skipNext": {
        const slot = slotToSkip(roomRoutineIn(context, asked.id), firedIn(context)[asked.id] ?? null, new Date());
        if (slot === null) return null;
        setSkip(context, asked.id, slot.getTime());
        context.changed();
        return slot.getTime();
      }
      case "dontSkip":
        setSkip(context, asked.id, null);
        context.changed();
        return null;
      case "runNow": {
        const routine = roomRoutineIn(context, asked.id);
        const run = startRoomRun(context, routine, new Date());
        saveRoomRuns(context, [...roomRunsIn(context), run]);
        context.changed();
        return run;
      }
    }
  },
};

/**
 * Routines: jobs a workspace or room runs on its own. In a workspace, each starts a fresh conversation on a profile;
 * in a room, each posts to the room timeline tagging its chosen room agents (or posts a plain scheduled message).
 */
const host: CanvasHost = {
  items: {},
  tools: {
    [GOAL_TOOL]: {
      description:
        "Says whether a scheduled routine run met the routine's goal. Call it once, before you end, in a run whose first message asks for it: the run then comes into the user's list only when the goal is met.",
      input: {
        type: "object",
        properties: {
          met: { type: "boolean", description: "True when the goal is met, false when it isn't." },
          summary: { type: "string", description: "One line on why." },
        },
        required: ["met", "summary"],
        additionalProperties: false,
      },
      onDemand: true,
      run: (input, context) => reportGoal(input, context),
    },
    [NOTE_TOOL]: {
      description:
        "Leaves a note for the next scheduled run of this routine: what this run found, and what the next one should compare with or pick up. Call it once, before you end, in a run whose first message asks for it. The next run's first message carries it, in place of the note this run got.",
      input: {
        type: "object",
        properties: {
          text: { type: "string", description: `The note, at most ${NOTE_MOST_CHARACTERS} characters.` },
        },
        required: ["text"],
        additionalProperties: false,
      },
      onDemand: true,
      run: (input, context) => leaveNote(input, context),
    },
  },

  background(context) {
    watchWorkspaces(context);
    void checkAll(context);
    setInterval(() => void checkAll(context), CHECK_EVERY_MS).unref?.();
  },

  activity(event) {
    tellRunEnded(event);
  },

  roomAnswer(event, context) {
    tellRoomRunAnswered(event, context);
  },

  workspaceTab: tabAction,
  workspaceTransfer: {
    exportWorkspace: (context) => exportWorkspaceRoutines(context),
    planImportWorkspace: (data, context) => planWorkspaceRoutinesImport(data, context),
    importWorkspace: (data, context) =>
      applyWorkspaceRoutinesImport(data, context, {
        startFromNow,
        clearSkip: (ctx, id) => setSkip(ctx, id, null),
        hasEnded,
      }),
  },
  roomTab: roomTabAction,
};

export default host;
