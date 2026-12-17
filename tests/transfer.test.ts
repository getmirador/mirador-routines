import { describe, expect, test } from "bun:test";
import host, { type Routine } from "../host.ts";
import type { CanvasPluginStorage, PluginProfile, PluginWorkspaceTransferContext } from "../mirador/api.ts";

function memoryStorage(initial: Record<string, unknown> = {}): CanvasPluginStorage {
  const data = new Map<string, unknown>(Object.entries(initial));
  return {
    get: (key) => data.get(key),
    set: (key, value) => {
      if (value === undefined) data.delete(key);
      else data.set(key, structuredClone(value));
    },
  };
}

function readOnlyStorage(inner: CanvasPluginStorage): CanvasPluginStorage {
  return {
    get: (key) => inner.get(key),
    set: () => {
      throw new Error("read-only storage");
    },
  };
}

function ctx(
  storage: CanvasPluginStorage,
  profiles: PluginProfile[],
  onChanged?: () => void,
): PluginWorkspaceTransferContext {
  return {
    workspace: { id: "ws-1", name: "shop", folder: "/tmp/shop" },
    storage,
    sharedStorage: memoryStorage(),
    profiles: () => profiles,
    changed: () => onChanged?.(),
  };
}

const SRC_PROFILES: PluginProfile[] = [
  { id: "src-daily", name: "Daily", agent: "claude", model: { id: "opus", name: "Opus 5.5" }, effort: "high" },
  { id: "src-local", name: "Local", agent: "opencode", model: null, effort: null },
];

const DST_PROFILES: PluginProfile[] = [
  { id: "dst-daily-uuid", name: "Daily", agent: "claude", model: { id: "opus", name: "Opus 5.5" }, effort: "high" },
];

describe("Routines workspaceTransfer (Plugin API 39)", () => {
  test("returns null when workspace has no routines", async () => {
    const exported = await host.workspaceTransfer!.exportWorkspace(
      ctx(readOnlyStorage(memoryStorage()), SRC_PROFILES),
      { includeSecrets: false },
    );
    expect(exported).toBeNull();
  });

  test("exports definitions without run history/notes, warns on active routines, remaps profile IDs, and starts from now", async () => {
    const srcStorage = memoryStorage({
      routines: [
        {
          id: "r-active",
          name: "Morning triage",
          profile: { id: "src-daily", name: "Old name" },
          model: { id: "opus", name: "Opus 5.5" },
          effort: { id: "high", name: "High" },
          what: "Check nightly CI",
          outcome: "a concise summary",
          schedule: { kind: "weekdays", time: "09:00" },
          on: true,
          runsInList: "goal",
          goal: "Any test failed",
          until: "2026-12-31",
        },
        {
          id: "r-paused",
          name: "Local cleanup",
          profile: { id: "src-local", name: "Local" },
          what: "Prune temp files",
          outcome: "short note",
          schedule: { kind: "hours", every: 6 },
          on: false,
        },
      ] satisfies Routine[],
      runs: [{ routineId: "r-active", conversationId: "conv-secret", status: "finished" }],
      fired: { "r-active": 12345 },
      notes: { "r-active": { text: "yesterday", from: "run 1", at: 123 } },
    });

    const exported = await host.workspaceTransfer!.exportWorkspace(
      ctx(readOnlyStorage(srcStorage), SRC_PROFILES),
      { includeSecrets: false },
    );
    expect(exported).not.toBeNull();
    const json = JSON.stringify(exported);
    expect(json).not.toContain("conv-secret");
    expect(json).not.toContain("src-daily");
    expect(json).not.toContain("yesterday");
    // Profile name refreshed from current profiles() ("Daily", not stale "Old name").
    expect(json).toContain('"profile":"Daily"');

    // Plan on a fresh target that has "Daily" but lacks "Local".
    const dstStorage = memoryStorage();
    const plan = await host.workspaceTransfer!.planImportWorkspace(
      exported!,
      ctx(readOnlyStorage(dstStorage), DST_PROFILES),
    );
    expect(plan.state).toBe("new");
    expect(plan.needs).toEqual(['Local cleanup (profile "Local")']);
    expect(plan.cautions).toEqual(["Starts scheduled agent runs: Morning triage"]);

    // Apply import: active routine remaps to dst-daily-uuid and sets `fired` so it starts from now without catching up.
    let changed = 0;
    await host.workspaceTransfer!.importWorkspace(
      exported!,
      ctx(dstStorage, DST_PROFILES, () => {
        changed++;
      }),
    );
    expect(changed).toBe(1);

    const imported = dstStorage.get("routines") as Routine[];
    expect(imported).toHaveLength(2);
    const active = imported.find((r) => r.name === "Morning triage")!;
    expect(active.profile).toEqual({ id: "dst-daily-uuid", name: "Daily" });
    expect(active.on).toBe(true);
    expect(active.goal).toBe("Any test failed");
    expect(active.runsInList).toBe("goal");
    expect(active.until).toBe("2026-12-31");

    const paused = imported.find((r) => r.name === "Local cleanup")!;
    expect(paused.profile).toEqual({ id: "", name: "Local" });
    expect(paused.on).toBe(false);

    // If a previously paused routine had an old fired timestamp from days ago and an import turns it on, startFromNow advances fired.
    const oldFired = Date.now() - 3 * 24 * 60 * 60 * 1000;
    dstStorage.set("fired", { [paused.id]: oldFired });
    const turnOnPaused = {
      version: 1,
      routines: [
        {
          name: "Local cleanup",
          profile: "Daily",
          what: "Prune temp files",
          outcome: "short note",
          schedule: { kind: "hours", every: 6 },
          on: true,
        },
      ],
    };
    await host.workspaceTransfer!.importWorkspace(turnOnPaused, ctx(dstStorage, DST_PROFILES));
    expect((dstStorage.get("fired") as Record<string, number>)[paused.id]).toBeGreaterThan(oldFired);
    // Restore paused state before checking exact replan below.
    await host.workspaceTransfer!.importWorkspace(exported!, ctx(dstStorage, DST_PROFILES));

    // Re-planning the same file against the target reports "same" with no cautions.
    const replan = await host.workspaceTransfer!.planImportWorkspace(
      exported!,
      ctx(readOnlyStorage(dstStorage), DST_PROFILES),
    );
    expect(replan.state).toBe("same");
    expect(replan.cautions).toBeUndefined();

    // Editing a routine's prompt in the file shows "different" + caution for the active routine and preserves its id on import.
    const updated = structuredClone(exported!) as { version: 1; routines: Array<Record<string, unknown>> };
    updated.routines[0]!.what = "Check nightly CI and flakes";
    const diffPlan = await host.workspaceTransfer!.planImportWorkspace(
      updated,
      ctx(readOnlyStorage(dstStorage), DST_PROFILES),
    );
    expect(diffPlan.state).toBe("different");
    expect(diffPlan.differs).toEqual(["Morning triage"]);
    expect(diffPlan.cautions).toEqual(["Starts scheduled agent runs: Morning triage"]);

    const idBefore = active.id;
    await host.workspaceTransfer!.importWorkspace(updated, ctx(dstStorage, DST_PROFILES));
    const afterUpdate = (dstStorage.get("routines") as Routine[]).find((r) => r.name === "Morning triage")!;
    expect(afterUpdate.id).toBe(idBefore);
    expect(afterUpdate.what).toBe("Check nightly CI and flakes");
  });

  test("rejects malformed import payloads cleanly", async () => {
    const storage = readOnlyStorage(memoryStorage());
    await expect(
      Promise.resolve().then(() => host.workspaceTransfer!.planImportWorkspace({ version: 2, routines: [] }, ctx(storage, DST_PROFILES))),
    ).rejects.toThrow(/unsupported data version/);
    await expect(
      Promise.resolve().then(() =>
        host.workspaceTransfer!.planImportWorkspace(
          {
            version: 1,
            routines: [{ name: "Bad", profile: "Daily", what: "x", outcome: "y", on: true, schedule: { kind: "daily", time: "99:99" } }],
          },
          ctx(storage, DST_PROFILES),
        ),
      ),
    ).rejects.toThrow(/not a time/);
    await expect(
      Promise.resolve().then(() =>
        host.workspaceTransfer!.planImportWorkspace(
          {
            version: 1,
            routines: [
              { name: "NoGoal", profile: "Daily", what: "x", outcome: "y", on: true, runsInList: "goal", schedule: { kind: "daily", time: "09:00" } },
            ],
          },
          ctx(storage, DST_PROFILES),
        ),
      ),
    ).rejects.toThrow(/goal is required/);
  });

  test("preserves duplicate-named routines across export, import, and re-import without overwriting", async () => {
    const srcStorage = memoryStorage({
      routines: [
        {
          id: "r-a",
          name: "Standup",
          profile: { id: "src-daily", name: "Daily" },
          what: "Summarize PRs",
          outcome: "short note",
          schedule: { kind: "weekdays", time: "09:00" },
          on: false,
        },
        {
          id: "r-b",
          name: "Standup",
          profile: { id: "src-daily", name: "Daily" },
          what: "Summarize incidents",
          outcome: "short note",
          schedule: { kind: "weekdays", time: "10:00" },
          on: false,
        },
      ] satisfies Routine[],
    });

    const exported = await host.workspaceTransfer!.exportWorkspace(
      ctx(readOnlyStorage(srcStorage), SRC_PROFILES),
      { includeSecrets: false },
    );

    const dstStorage = memoryStorage();
    const firstPlan = await host.workspaceTransfer!.planImportWorkspace(
      exported!,
      ctx(readOnlyStorage(dstStorage), DST_PROFILES),
    );
    expect(firstPlan.state).toBe("new");

    await host.workspaceTransfer!.importWorkspace(exported!, ctx(dstStorage, DST_PROFILES));
    const imported = dstStorage.get("routines") as Routine[];
    expect(imported).toHaveLength(2);
    expect(imported.map((r) => r.what)).toEqual(["Summarize PRs", "Summarize incidents"]);

    // Re-importing on the source (or target) machine keeps both distinct prompts intact and reports "same".
    const replan = await host.workspaceTransfer!.planImportWorkspace(
      exported!,
      ctx(readOnlyStorage(dstStorage), DST_PROFILES),
    );
    expect(replan.state).toBe("same");

    await host.workspaceTransfer!.importWorkspace(exported!, ctx(dstStorage, DST_PROFILES));
    expect((dstStorage.get("routines") as Routine[]).map((r) => r.what)).toEqual([
      "Summarize PRs",
      "Summarize incidents",
    ]);

    // Also works when an older export omits ids (matched by name + what without overwriting).
    const noIds = {
      version: 1,
      routines: [
        { name: "Standup", profile: "Daily", what: "Summarize PRs", outcome: "short note", schedule: { kind: "weekdays", time: "09:00" }, on: false },
        { name: "Standup", profile: "Daily", what: "Summarize incidents", outcome: "short note", schedule: { kind: "weekdays", time: "10:00" }, on: false },
      ],
    };
    const blank = memoryStorage();
    await host.workspaceTransfer!.importWorkspace(noIds, ctx(blank, DST_PROFILES));
    expect((blank.get("routines") as Routine[]).map((r) => r.what)).toEqual([
      "Summarize PRs",
      "Summarize incidents",
    ]);
  });

  test("pauses unresolved-profile routines on import, skips caution, and reconnects automatically when profile arrives", async () => {
    const payload = {
      version: 1,
      routines: [
        {
          name: "Waiting for profile",
          profile: "MissingProfile",
          what: "Check status",
          outcome: "summary",
          schedule: { kind: "daily", time: "09:00" },
          on: true,
        },
        {
          name: "Ended routine",
          profile: "Daily",
          what: "Old campaign",
          outcome: "summary",
          schedule: { kind: "daily", time: "09:00" },
          on: true,
          until: "2020-01-01",
        },
      ],
    };

    const dstStorage = memoryStorage();
    const plan = await host.workspaceTransfer!.planImportWorkspace(
      payload,
      ctx(readOnlyStorage(dstStorage), DST_PROFILES),
    );
    expect(plan.state).toBe("new");
    expect(plan.needs).toEqual(['Waiting for profile (profile "MissingProfile")']);
    // Neither an unresolved-profile routine nor an ended routine will run, so no active-runs caution is emitted.
    expect(plan.cautions).toBeUndefined();

    await host.workspaceTransfer!.importWorkspace(payload, ctx(dstStorage, DST_PROFILES));
    const stored = dstStorage.get("routines") as Routine[];
    const waiting = stored.find((r) => r.name === "Waiting for profile")!;
    expect(waiting.on).toBe(false);
    expect(waiting.profile).toEqual({ id: "", name: "MissingProfile" });

    // Re-planning while profile is still missing reports "same" instead of spurious "different".
    const replanMissing = await host.workspaceTransfer!.planImportWorkspace(
      payload,
      ctx(readOnlyStorage(dstStorage), DST_PROFILES),
    );
    expect(replanMissing.state).toBe("same");

    // Once MissingProfile is created in Mirador, tab state reconnects its id automatically via profileNow.
    const profilesWithNew: PluginProfile[] = [
      ...DST_PROFILES,
      { id: "new-prof-uuid", name: "MissingProfile", agent: "claude", model: null, effort: null },
    ];
    const tabState = (await host.workspaceTab!.state({
      workspace: { id: "ws-1", name: "shop", folder: "/tmp/shop" },
      storage: dstStorage,
      sharedStorage: memoryStorage(),
      profiles: () => profilesWithNew,
      changed: () => {},
      startConversation: async () => ({ id: "c-1", profile: "Daily" }),
      profileChoices: async () => null,
      bringUp: () => {},
    })) as { routines: Routine[] };
    const reconnected = tabState.routines.find((r) => r.name === "Waiting for profile")!;
    expect(reconnected.profile).toEqual({ id: "new-prof-uuid", name: "MissingProfile" });
  });

  test("clears model and effort when matched profile uses a different agent and ignores cron trailing spaces", async () => {
    const srcStorage = memoryStorage({
      routines: [
        {
          id: "r-cron",
          name: "Hourly cron",
          profile: { id: "src-daily", name: "Daily" },
          model: { id: "claude-opus", name: "Opus" },
          effort: { id: "high", name: "High" },
          what: "Run audit",
          outcome: "summary",
          schedule: { kind: "cron", cron: "0 9 * * *   " },
          on: true,
        },
      ] satisfies Routine[],
    });

    const exported = await host.workspaceTransfer!.exportWorkspace(
      ctx(readOnlyStorage(srcStorage), SRC_PROFILES),
      { includeSecrets: false },
    );

    // Re-planning on the source machine with trailing cron whitespace reports "same" with no caution.
    const selfPlan = await host.workspaceTransfer!.planImportWorkspace(
      exported!,
      ctx(readOnlyStorage(srcStorage), SRC_PROFILES),
    );
    expect(selfPlan.state).toBe("same");
    expect(selfPlan.cautions).toBeUndefined();

    // Target has a profile named "Daily", but backed by codex instead of claude.
    const codexProfiles: PluginProfile[] = [
      { id: "dst-codex", name: "Daily", agent: "codex", model: null, effort: null },
    ];
    const dstStorage = memoryStorage();
    const crossAgentPlan = await host.workspaceTransfer!.planImportWorkspace(
      exported!,
      ctx(readOnlyStorage(dstStorage), codexProfiles),
    );
    expect(crossAgentPlan.needs).toEqual(["Hourly cron (model/effort for Daily)"]);

    await host.workspaceTransfer!.importWorkspace(exported!, ctx(dstStorage, codexProfiles));
    const imported = (dstStorage.get("routines") as Routine[])[0]!;
    expect(imported.profile).toEqual({ id: "dst-codex", name: "Daily" });
    expect(imported.model).toBeNull();
    expect(imported.effort).toBeNull();
  });
});
