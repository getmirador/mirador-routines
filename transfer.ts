import type { Offered, Routine, RunsInList } from "./host.ts";
import type { CanvasPluginStorage, PluginProfile, PluginWorkspaceTransferContext, PluginWorkspaceTransferPlan } from "./mirador/api.ts";
import { describeSchedule, isLastDay, lastDayEnds, minutesOfTime, parseCron, type Schedule } from "./schedule.ts";

export interface ExportedRoutine {
  id?: string;
  name: string;
  profile: string;
  profileAgent?: string;
  model?: Offered | null;
  effort?: Offered | null;
  what: string;
  outcome: string;
  schedule: Schedule;
  on: boolean;
  until?: string | null;
  runsInList?: RunsInList;
  goal?: string;
}

export interface RoutinesExportData {
  version: 1;
  routines: ExportedRoutine[];
}

type StoredRoutine = Omit<Routine, "profile"> & { profile: Routine["profile"] | string };

const RUNS_IN_LIST = new Set<RunsInList>(["every", "failed", "goal"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readStoredRoutines(storage: CanvasPluginStorage): StoredRoutine[] {
  const raw = storage.get("routines");
  return Array.isArray(raw) ? (raw as StoredRoutine[]) : [];
}

function profileNameAndAgent(kept: Routine["profile"] | string, profiles: PluginProfile[]): { name: string; agent?: string } {
  if (typeof kept === "string") {
    const match = profiles.find((p) => p.name.toLowerCase() === kept.trim().toLowerCase());
    return match ? { name: match.name, agent: match.agent } : { name: kept.trim() };
  }
  const byId = kept.id ? profiles.find((p) => p.id === kept.id) : undefined;
  if (byId) return { name: byId.name, agent: byId.agent };
  const byName = kept.name ? profiles.find((p) => p.name.toLowerCase() === kept.name.trim().toLowerCase()) : undefined;
  return byName ? { name: byName.name, agent: byName.agent } : { name: kept.name.trim() };
}

function resolveProfile(profileName: string, profileAgent: string | undefined, profiles: PluginProfile[]): PluginProfile | undefined {
  const lower = profileName.trim().toLowerCase();
  if (!lower) return undefined;
  if (profileAgent) {
    const exact = profiles.find((p) => p.name.toLowerCase() === lower && p.agent === profileAgent);
    if (exact) return exact;
  }
  return profiles.find((p) => p.name.toLowerCase() === lower);
}

function routineLabel(name: string): string {
  return name.trim() || "Untitled routine";
}

function hasEndedAt(until: string | null | undefined, now: Date): boolean {
  const endsAt = lastDayEnds(until);
  return endsAt !== null && now.getTime() > endsAt;
}

function normalizeScheduleForCompare(schedule: Schedule): Schedule {
  switch (schedule.kind) {
    case "daily":
    case "weekdays":
      return { kind: schedule.kind, time: schedule.time.trim() };
    case "days":
      return { kind: "days", days: [...schedule.days], time: schedule.time.trim() };
    case "hours":
      return { kind: "hours", every: schedule.every };
    case "cron":
      return { kind: "cron", cron: schedule.cron.trim() };
  }
}

function normalizeOffered(value: unknown, field: string): Offered | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (!isPlainObject(value) || typeof value.id !== "string" || !value.id.trim() || typeof value.name !== "string") {
    throw new Error(`Routines import: ${field} must be { id, name } or null.`);
  }
  return { id: value.id, name: value.name };
}

function parseSchedule(value: unknown, field: string): Schedule {
  if (!isPlainObject(value) || typeof value.kind !== "string") {
    throw new Error(`Routines import: ${field} must be a schedule object.`);
  }
  let schedule: Schedule;
  switch (value.kind) {
    case "daily":
    case "weekdays":
      if (typeof value.time !== "string") throw new Error(`Routines import: ${field}.time must be a string.`);
      minutesOfTime(value.time);
      schedule = { kind: value.kind, time: value.time.trim() };
      break;
    case "days":
      if (
        !Array.isArray(value.days) ||
        value.days.length === 0 ||
        !value.days.every((d) => typeof d === "number" && Number.isInteger(d) && d >= 0 && d <= 6)
      ) {
        throw new Error(`Routines import: ${field}.days must be a non-empty list of weekdays (0–6).`);
      }
      if (typeof value.time !== "string") throw new Error(`Routines import: ${field}.time must be a string.`);
      minutesOfTime(value.time);
      schedule = { kind: "days", days: [...value.days], time: value.time.trim() };
      break;
    case "hours":
      if (typeof value.every !== "number" || !Number.isInteger(value.every) || value.every < 1 || value.every > 24) {
        throw new Error(`Routines import: ${field}.every must be a whole number from 1 to 24.`);
      }
      schedule = { kind: "hours", every: value.every };
      break;
    case "cron":
      if (typeof value.cron !== "string" || !value.cron.trim()) {
        throw new Error(`Routines import: ${field}.cron must be a non-empty cron line.`);
      }
      parseCron(value.cron.trim());
      schedule = { kind: "cron", cron: value.cron.trim() };
      break;
    default:
      throw new Error(`Routines import: unsupported schedule kind "${value.kind}".`);
  }
  describeSchedule(schedule);
  return schedule;
}

export function parseRoutinesExportData(raw: Record<string, unknown>): RoutinesExportData {
  if (!isPlainObject(raw)) throw new Error("Routines import: data must be an object.");
  if (raw.version !== 1) throw new Error(`Routines import: unsupported data version "${String(raw.version)}".`);
  if (!Array.isArray(raw.routines)) throw new Error("Routines import: routines must be an array.");

  const routines: ExportedRoutine[] = raw.routines.map((entry, idx) => {
    if (!isPlainObject(entry)) throw new Error(`Routines import: routines[${idx}] must be an object.`);
    if (entry.id !== undefined && (typeof entry.id !== "string" || !entry.id.trim())) {
      throw new Error(`Routines import: routines[${idx}].id must be a non-empty string.`);
    }
    if (typeof entry.name !== "string") throw new Error(`Routines import: routines[${idx}].name must be a string.`);
    if (typeof entry.profile !== "string" || !entry.profile.trim()) {
      throw new Error(`Routines import: routines[${idx}].profile is required.`);
    }
    if (entry.profileAgent !== undefined && typeof entry.profileAgent !== "string") {
      throw new Error(`Routines import: routines[${idx}].profileAgent must be a string.`);
    }
    if (typeof entry.what !== "string") throw new Error(`Routines import: routines[${idx}].what must be a string.`);
    if (typeof entry.outcome !== "string") throw new Error(`Routines import: routines[${idx}].outcome must be a string.`);
    if (typeof entry.on !== "boolean") throw new Error(`Routines import: routines[${idx}].on must be a boolean.`);

    const schedule = parseSchedule(entry.schedule, `routines[${idx}].schedule`);
    const model = normalizeOffered(entry.model, `routines[${idx}].model`);
    const effort = normalizeOffered(entry.effort, `routines[${idx}].effort`);

    let until: string | undefined;
    if (entry.until !== undefined && entry.until !== null && entry.until !== "") {
      if (typeof entry.until !== "string" || !isLastDay(entry.until)) {
        throw new Error(`Routines import: routines[${idx}].until must be YYYY-MM-DD.`);
      }
      until = entry.until;
    }

    let runsInList: RunsInList | undefined;
    if (entry.runsInList !== undefined) {
      if (typeof entry.runsInList !== "string" || !RUNS_IN_LIST.has(entry.runsInList as RunsInList)) {
        throw new Error(`Routines import: routines[${idx}].runsInList must be every, failed, or goal.`);
      }
      if (entry.runsInList !== "every") runsInList = entry.runsInList as RunsInList;
    }

    let goal: string | undefined;
    if (entry.goal !== undefined) {
      if (typeof entry.goal !== "string") throw new Error(`Routines import: routines[${idx}].goal must be a string.`);
      goal = entry.goal.trim();
    }
    if (runsInList === "goal" && !goal) {
      throw new Error(`Routines import: routines[${idx}].goal is required when runsInList is "goal".`);
    }

    return {
      ...(typeof entry.id === "string" ? { id: entry.id.trim() } : {}),
      name: entry.name,
      profile: entry.profile.trim(),
      ...(entry.profileAgent?.trim() ? { profileAgent: entry.profileAgent.trim() } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(effort !== undefined ? { effort } : {}),
      what: entry.what,
      outcome: entry.outcome,
      schedule,
      on: entry.on,
      ...(until ? { until } : {}),
      ...(runsInList ? { runsInList } : {}),
      ...(runsInList === "goal" && goal ? { goal } : {}),
    };
  });

  return { version: 1, routines };
}

function comparableShape(routine: ExportedRoutine) {
  return {
    name: routine.name,
    profile: routine.profile.toLowerCase(),
    model: routine.model ?? null,
    effort: routine.effort ?? null,
    what: routine.what,
    outcome: routine.outcome,
    schedule: normalizeScheduleForCompare(routine.schedule),
    on: routine.on,
    until: routine.until ?? null,
    runsInList: routine.runsInList ?? "every",
    goal: (routine.runsInList ?? "every") === "goal" ? (routine.goal ?? "").trim() : "",
  };
}

function exportedFromStored(stored: StoredRoutine, profiles: PluginProfile[]): ExportedRoutine {
  const { name: profile, agent: profileAgent } = profileNameAndAgent(stored.profile, profiles);
  const runsInList = stored.runsInList && stored.runsInList !== "every" ? stored.runsInList : undefined;
  return {
    ...(stored.id ? { id: stored.id } : {}),
    name: stored.name,
    profile,
    ...(profileAgent ? { profileAgent } : {}),
    ...(stored.model ? { model: stored.model } : {}),
    ...(stored.effort ? { effort: stored.effort } : {}),
    what: stored.what,
    outcome: stored.outcome,
    schedule: normalizeScheduleForCompare(stored.schedule),
    on: Boolean(stored.on),
    ...(stored.until ? { until: stored.until } : {}),
    ...(runsInList ? { runsInList } : {}),
    ...(runsInList === "goal" && stored.goal?.trim() ? { goal: stored.goal.trim() } : {}),
  };
}

/** Matches an imported routine against unclaimed local routines by id, then (name + what), then name alone. */
function findMatchingIndex<T extends { id?: string; name: string; what: string }>(
  imp: ExportedRoutine,
  locals: T[],
  claimed: Set<number>,
): number {
  if (imp.id) {
    const byId = locals.findIndex((each, i) => !claimed.has(i) && each.id === imp.id);
    if (byId !== -1) return byId;
  }
  const impName = imp.name.trim().toLowerCase();
  const impWhat = imp.what.trim();
  const byNameAndWhat = locals.findIndex(
    (each, i) => !claimed.has(i) && each.name.trim().toLowerCase() === impName && each.what.trim() === impWhat,
  );
  if (byNameAndWhat !== -1) return byNameAndWhat;
  if (impName) {
    return locals.findIndex((each, i) => !claimed.has(i) && each.name.trim().toLowerCase() === impName);
  }
  return -1;
}

function agentDiffers(matched: PluginProfile | undefined, imp: ExportedRoutine): boolean {
  return Boolean(matched && imp.profileAgent && matched.agent !== imp.profileAgent);
}

export function exportWorkspaceRoutines(
  context: Pick<PluginWorkspaceTransferContext, "storage" | "profiles">,
): Record<string, unknown> | null {
  const stored = readStoredRoutines(context.storage);
  if (stored.length === 0) return null;
  const profiles = context.profiles();
  const routines = stored.map((each) => exportedFromStored(each, profiles));
  return { version: 1, routines } satisfies RoutinesExportData as unknown as Record<string, unknown>;
}

export function planWorkspaceRoutinesImport(
  rawData: Record<string, unknown>,
  context: Pick<PluginWorkspaceTransferContext, "storage" | "profiles">,
  now = new Date(),
): PluginWorkspaceTransferPlan {
  const data = parseRoutinesExportData(rawData);
  const profiles = context.profiles();
  const locals = readStoredRoutines(context.storage).map((each) => exportedFromStored(each, profiles));
  const claimed = new Set<number>();

  const differs: string[] = [];
  const needs: string[] = [];
  const activeToWarn: string[] = [];
  let hasNew = false;

  for (const imp of data.routines) {
    const label = routineLabel(imp.name);
    const matchedProfile = resolveProfile(imp.profile, imp.profileAgent, profiles);
    const wrongAgent = agentDiffers(matchedProfile, imp);
    if (!matchedProfile) {
      needs.push(`${label} (profile "${imp.profile}")`);
    } else if (wrongAgent && (imp.model || imp.effort)) {
      needs.push(`${label} (model/effort for ${matchedProfile.name})`);
    }

    const effectiveImp: ExportedRoutine = {
      ...imp,
      ...(wrongAgent ? { model: null, effort: null } : {}),
      ...(!matchedProfile ? { on: false } : {}),
    };
    const willRun = Boolean(effectiveImp.on && !hasEndedAt(imp.until, now));

    const matchIdx = findMatchingIndex(imp, locals, claimed);
    if (matchIdx === -1) {
      hasNew = true;
      if (willRun) activeToWarn.push(label);
      continue;
    }
    claimed.add(matchIdx);
    const local = locals[matchIdx]!;
    const same = JSON.stringify(comparableShape(local)) === JSON.stringify(comparableShape(effectiveImp));
    if (!same) {
      differs.push(label);
      if (willRun) activeToWarn.push(label);
    }
  }

  const cautions =
    activeToWarn.length > 0 ? [`Starts scheduled agent runs: ${activeToWarn.join(", ")}`] : undefined;

  if (differs.length > 0) {
    return { state: "different", differs, needs, ...(cautions && { cautions }) };
  }
  return { state: hasNew ? "new" : "same", needs, ...(cautions && { cautions }) };
}

export interface RoutinesImportHelpers {
  startFromNow(context: { storage: CanvasPluginStorage }, routine: Pick<Routine, "id" | "name" | "schedule" | "until">): void;
  clearSkip(context: { storage: CanvasPluginStorage }, routineId: string): void;
  hasEnded(routine: { until?: string | null }, now: Date): boolean;
}

export function applyWorkspaceRoutinesImport(
  rawData: Record<string, unknown>,
  context: PluginWorkspaceTransferContext,
  helpers: RoutinesImportHelpers,
  now = new Date(),
): void {
  const data = parseRoutinesExportData(rawData);
  const profiles = context.profiles();
  const locals = readStoredRoutines(context.storage).map((each) => ({
    ...each,
    profile: typeof each.profile === "string" ? { id: "", name: each.profile } : each.profile,
  })) as Routine[];

  // Match strictly against the pre-import `locals` with a `claimed` set so duplicate-named imported routines never overwrite each other.
  const claimed = new Set<number>();
  const result = [...locals];
  const usedIds = new Set(locals.map((each) => each.id));

  for (const imp of data.routines) {
    const matchIdx = findMatchingIndex(imp, locals, claimed);
    const before = matchIdx !== -1 ? locals[matchIdx] : undefined;
    if (matchIdx !== -1) claimed.add(matchIdx);

    const matchedProfile = resolveProfile(imp.profile, imp.profileAgent, profiles);
    const wrongAgent = agentDiffers(matchedProfile, imp);
    const profile = matchedProfile ? { id: matchedProfile.id, name: matchedProfile.name } : { id: "", name: imp.profile };

    let nextId = before?.id;
    if (!nextId) {
      nextId = imp.id && !usedIds.has(imp.id) ? imp.id : crypto.randomUUID();
      usedIds.add(nextId);
    }

    const next: Routine = {
      id: nextId,
      name: imp.name,
      profile,
      model: wrongAgent ? null : (imp.model ?? null),
      effort: wrongAgent ? null : (imp.effort ?? null),
      what: imp.what,
      outcome: imp.outcome,
      schedule: imp.schedule,
      // Pause unresolved-profile routines so they don't log a failed run at every slot until their profile exists.
      on: matchedProfile ? imp.on : false,
      ...(imp.until ? { until: imp.until } : {}),
      ...(imp.runsInList && imp.runsInList !== "every" ? { runsInList: imp.runsInList } : {}),
      ...(imp.runsInList === "goal" && imp.goal ? { goal: imp.goal } : {}),
    };

    const rescheduled =
      before !== undefined &&
      JSON.stringify(normalizeScheduleForCompare(before.schedule)) !== JSON.stringify(normalizeScheduleForCompare(next.schedule));
    if (rescheduled) helpers.clearSkip(context, next.id);
    if (next.on && (before === undefined || rescheduled || before.on === false || helpers.hasEnded(before, now))) {
      helpers.startFromNow(context, next);
    }

    if (matchIdx !== -1) result[matchIdx] = next;
    else result.push(next);
  }

  context.storage.set("routines", result);
  context.changed();
}
