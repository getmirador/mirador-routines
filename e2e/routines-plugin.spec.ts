/** Drives the Routines tab in a real Mirador: scripts/e2e.sh runs it against a test host of Mirador's checkout. */
import { expect, test, type Page } from "@playwright/test";
import { helpers, startHostWithThisPlugin, type HostWithThisPlugin, type TestHost } from "./mirador.ts";

let host: TestHost;
let agentSaw: HostWithThisPlugin["agentSaw"];
let agentDid: HostWithThisPlugin["agentDid"];

test.describe.configure({ mode: "serial" });

test.beforeAll(async () => {
  ({ host, agentSaw, agentDid } = await startHostWithThisPlugin());
});
test.afterAll(async () => {
  await host?.stop();
  await host?.cleanUp();
});

const tabView = (page: Page) => page.frameLocator(".canvas-panel:visible .canvas-frame.workspace-tab iframe");
const tabToggle = (page: Page) => page.locator(".canvas-panel:visible .workspace-tab-toggle", { hasText: "Routines" });

test("the Routines tab draws the workspace's routines, edits one, runs it now, and runs it by itself once it comes due", async ({ page }) => {
  await helpers().signIn(page, host);
  await helpers().addWorkspace(page, host.projectDir);
  const profiles = await helpers().createProfile(page, "nightly", "", "", "opencode");
  await profiles.getByRole("button", { name: "Close" }).click();
  await page.getByLabel("Agent", { exact: true }).selectOption({ label: "nightly · opencode" });
  const previousUrl = page.url();
  await page.getByRole("button", { name: "+ New conversation" }).click();
  await expect(page).not.toHaveURL(previousUrl);

  await test.step("the empty tab offers a new routine", async () => {
    await tabToggle(page).click();
    await helpers().untilFramePainted(page, page.locator(".canvas-panel:visible .canvas-frame.workspace-tab iframe"));
    await expect(tabView(page).locator(".routines h1")).toHaveText("Routines");
    await expect(tabView(page).getByText("Nothing runs here yet.")).toBeVisible();
  });

  await test.step("the empty tab's templates start a routine already written", async () => {
    await tabView(page).locator(".template", { hasText: "Nightly e2e check" }).click();
    await expect(tabView(page).locator('[name="name"]')).toHaveValue("Nightly e2e check");
    await expect(tabView(page).locator('[name="preset"]:checked')).toHaveValue("daily");
    await tabView(page).getByRole("button", { name: "Cancel" }).click();
    await expect(tabView(page).locator(".editor")).toHaveCount(0);
  });

  await test.step("a new routine's editor starts in Name, and never pulls the cursor back there from a field typed in since", async () => {
    const tab = tabView(page);
    await tab.locator("body").evaluate(() => {
      const held: FrameRequestCallback[] = [];
      Object.assign(window, { heldFrames: held, paintedFrames: window.requestAnimationFrame });
      window.requestAnimationFrame = (callback) => held.push(callback);
    });
    await tab.getByRole("button", { name: "New routine" }).click();
    await expect(tab.locator('[name="name"]')).toBeFocused();
    await tab.locator('[name="what"]').click();
    await tab.locator("body").evaluate(() => {
      const { heldFrames, paintedFrames } = window as unknown as { heldFrames: FrameRequestCallback[]; paintedFrames: typeof requestAnimationFrame };
      window.requestAnimationFrame = paintedFrames;
      for (const callback of heldFrames.splice(0)) callback(performance.now());
    });
    await page.keyboard.type("Read the newest e2e results.");
    await expect(tab.locator('[name="what"]')).toHaveValue("Read the newest e2e results.");
    await expect(tab.locator('[name="name"]')).toHaveValue("");
    await tab.getByRole("button", { name: "Cancel" }).click();
    await expect(tab.locator(".editor")).toHaveCount(0);
  });

  await test.step("the editor previews the schedule and saves the routine", async () => {
    await tabView(page).getByRole("button", { name: "New routine" }).click();
    await tabView(page).locator('[name="name"]').fill("Check e2e results");
    await tabView(page).locator('[name="profile"]').selectOption({ label: "nightly · opencode" });
    await tabView(page).locator('[name="what"]').fill("Read the newest e2e results.");
    await tabView(page).locator('[name="outcome"]').fill("a page listing what failed and why.");
    await tabView(page).locator('[name="preset"][value="daily"]').check();
    await tabView(page).locator('[name="time"]').fill("07:30");
    await expect(tabView(page).locator(".preview")).toContainText("Every day at 07:30 · next");
    await tabView(page).getByRole("button", { name: "Save routine" }).click();
    await expect(tabView(page).locator(".routine-list li")).toHaveCount(1);
    await expect(tabView(page).locator(".when-words")).toContainText("Every day at 07:30");
    await expect(tabView(page).locator(".when-words .countdown")).toHaveText(/^in \d+(h \d+m|m|s)$/);
    await expect(tabView(page).locator(".pill.next")).toContainText("Next · Check e2e results in");
    await expect(tabView(page).locator(".week .lane", { hasText: "Check e2e results" }).locator(".dot.slot.next")).toHaveCount(1);
    const looseText = await tabView(page).locator("main").evaluate((main) => [...main.childNodes].filter((node) => node.nodeType === Node.TEXT_NODE).map((node) => node.textContent));
    expect(looseText, "the closed editor leaves nothing behind, not the word null").toEqual([]);
  });

  await test.step("Edit opens the routine as it was saved, with only its chosen days ticked", async () => {
    const tab = tabView(page);
    await tab.getByRole("button", { name: "Edit" }).click();
    await expect(tab.locator('[name="preset"]:checked')).toHaveValue("daily");
    await expect(tab.locator('[name="time"]')).toHaveValue("07:30");
    await tab.locator('[name="preset"][value="days"]').check();
    await expect(tab.locator('[name="day"]:checked'), "a routine with no chosen days starts with none ticked").toHaveCount(0);
    for (const day of ["Mon", "Thu"]) await tab.locator(".day", { hasText: day }).locator("input").check();
    await expect(tab.locator(".preview")).toContainText("Mon, Thu at 07:30 · next");
    await tab.getByRole("button", { name: "Save routine" }).click();
    await expect(tab.locator(".when-words")).toContainText("Mon, Thu at 07:30");

    await tab.getByRole("button", { name: "Edit" }).click();
    await expect(tab.locator('[name="preset"]:checked')).toHaveValue("days");
    await expect(tab.locator('[name="day"]:checked')).toHaveCount(2);
    await expect(tab.locator(".day", { hasText: "Mon" }).locator("input")).toBeChecked();
    await expect(tab.locator(".day", { hasText: "Thu" }).locator("input")).toBeChecked();
    await tab.getByRole("button", { name: "Cancel" }).click();
    await expect(tab.locator(".editor")).toHaveCount(0);
  });

  await test.step("Run now starts a conversation on the profile, which the tab lists as a run", async () => {
    await tabView(page).getByRole("button", { name: "Run now" }).click();
    await expect(tabView(page).locator(".run-list li")).toHaveCount(1);
    await expect(tabView(page).locator(".run-title")).toContainText("Check e2e results ·");
    await expect.poll(agentSaw).toContain("Read the newest e2e results.");
    await expect.poll(agentSaw).toContain("a page listing what failed and why.");
    await expect(tabView(page).locator(".week .lane", { hasText: "Check e2e results" }).locator(".dot:not(.slot)")).toHaveCount(1);
    await expect(tabView(page).locator(".routine-list li .history .dot")).toHaveCount(1);
  });

  await test.step("after a run by hand, Skip next steps over the coming run, and Don't skip puts it back", async () => {
    const card = tabView(page).locator(".routine-list li");
    const lane = tabView(page).locator(".week .lane", { hasText: "Check e2e results" });
    const countdown = card.locator(".when-words .countdown");
    const comingRun = await countdown.getAttribute("data-until");
    await card.getByRole("button", { name: "Skip next" }).click();
    await expect(card.locator(".skipped-note")).toHaveText(/^(Mon|Thu) 07:30 skipped$/);
    await expect(countdown, "the countdown moves on to the run after").not.toHaveAttribute("data-until", comingRun!);
    await expect(lane.locator(".dot.slot.skipped")).toHaveCount(1);
    await expect(tabView(page).locator(".legend")).toHaveText("donefailedworkingcoming upskipped");
    await expect(tabView(page).locator(".pill.next")).toContainText("Next · Check e2e results in");

    await card.getByRole("button", { name: "Don't skip" }).click();
    await expect(card.locator(".skipped-note")).toHaveCount(0);
    await expect(countdown).toHaveAttribute("data-until", comingRun!);
    await expect(lane.locator(".dot.slot.skipped")).toHaveCount(0);
    await expect(tabView(page).locator(".legend")).toHaveText("donefailedworkingcoming up");
    await expect(card.getByRole("button", { name: "Skip next" })).toBeVisible();
  });

  await test.step("the editor offers the models and efforts the profile's agent lists, and a run starts on the ones chosen", async () => {
    const tab = tabView(page);
    await tab.getByRole("button", { name: "Edit" }).click();
    await expect(tab.locator('[name="model"] option')).toHaveText(["Agent's default", "Default (recommended)", "Opus", "Haiku"]);
    await expect(tab.locator('[name="effort"] option')).toHaveText(["Agent's default", "Low", "High"]);
    await expect(tab.locator('[name="model"]'), "a routine that never chose one runs on the profile's own").toHaveValue("");
    await tab.locator('[name="model"]').selectOption("opus");
    await tab.locator('[name="effort"]').selectOption("high");
    await tab.getByRole("button", { name: "Save routine" }).click();
    await expect(tab.locator(".routine-list li .chip")).toHaveText("nightly · Opus · High");

    await tab.getByRole("button", { name: "Edit" }).click();
    await expect(tab.locator('[name="model"]')).toHaveValue("opus");
    await expect(tab.locator('[name="effort"]')).toHaveValue("high");
    await tab.getByRole("button", { name: "Cancel" }).click();

    await tab.getByRole("button", { name: "Run now" }).click();
    await expect(tab.locator(".run-list li")).toHaveCount(2);
    await expect.poll(agentDid).toContain("set model to opus");
    await expect.poll(agentDid).toContain("set effort to high");
  });

  await test.step("Profile's own names the profile's model as its agent names it now, once the profile's environment renames it, also in an editor left open", async () => {
    const renameOpus = async (name: string) => {
      const dialog = await helpers().openProfiles(page);
      await dialog.locator(".profile-list li", { hasText: "nightly" }).click();
      await helpers().openProfileTab(dialog, "Launch");
      await dialog.getByRole("button", { name: "Edit environment" }).click();
      await dialog.getByLabel("Environment", { exact: true }).fill(`FAKE_ACP_OPUS_NAME="${name}"`);
      await helpers().openProfileTab(dialog, "Defaults");
      await dialog.getByLabel("Profile model", { exact: true }).selectOption("opus", { timeout: 60_000 });
      await dialog.getByRole("button", { name: "Save", exact: true }).click();
      await expect(dialog.locator(".saved")).toHaveText("Saved");
      await dialog.getByRole("button", { name: "Close" }).click();
    };
    const tab = tabView(page);
    const models = tab.locator('[name="model"] option');

    await renameOpus("Opus 4.7");
    await tab.getByRole("button", { name: "Edit" }).click();
    await expect(models, "not the name the runs before the rename were offered").toHaveText(["Profile's own · Opus 4.7", "Default (recommended)", "Opus 4.7", "Haiku"]);

    await renameOpus("Opus 5");
    await expect(models).toHaveText(["Profile's own · Opus 5", "Default (recommended)", "Opus 5", "Haiku"]);
    await expect(tab.locator('[name="model"]'), "the open editor keeps the model the routine chose").toHaveValue("opus");
    await tab.getByRole("button", { name: "Cancel" }).click();
    await expect(tab.locator(".editor")).toHaveCount(0);
  });

  await test.step("a renamed profile keeps its routine: the card names it by its new name, and Run now starts on it", async () => {
    const dialog = await helpers().openProfiles(page);
    await dialog.locator(".profile-list li", { hasText: "nightly" }).click();
    await helpers().openProfileTab(dialog, "Launch");
    await dialog.getByLabel("Profile name").fill("nightly runs");
    await dialog.getByRole("button", { name: "Save", exact: true }).click();
    await dialog.getByRole("button", { name: "Close" }).click();
    const tab = tabView(page);
    await expect(tab.locator(".routine-list li .chip")).toHaveText("nightly runs · Opus · High");
    await expect(tab.locator(".when-words.failed")).toHaveCount(0);
    await tab.getByRole("button", { name: "Run now" }).click();
    await expect(tab.locator(".run-list li")).toHaveCount(3);
    await expect.poll(() => agentSaw().split("Read the newest e2e results.").length - 1).toBe(3);
    await expect(tab.locator(".run-problem")).toHaveCount(0);
  });

  await test.step("a deleted profile is flagged on its routine, whose run fails saying why, and the editor won't save it until another is chosen", async () => {
    const dialog = await helpers().createProfile(page, "spare", "", "", "opencode");
    await dialog.locator(".profile-list li", { hasText: "nightly runs" }).click();
    await dialog.getByRole("button", { name: "Delete profile" }).click();
    await dialog.getByRole("button", { name: "Confirm: Delete profile" }).click();
    await dialog.getByRole("button", { name: "Close" }).click();
    const tab = tabView(page);
    const gone = "the profile it runs on, nightly runs, is gone; edit it to choose another";
    await expect(tab.locator(".when-words.failed")).toContainText(gone);

    await tab.getByRole("button", { name: "Run now" }).click();
    await expect(tab.locator(".run-list li")).toHaveCount(4);
    await expect(tab.locator(".run-list li").first().locator(".status")).toHaveText("failed");
    await expect(tab.locator(".run-list li").first().locator(".run-problem")).toHaveText(gone);

    await tab.getByRole("button", { name: "Edit" }).click();
    await expect(tab.locator('[name="profile"] option:checked'), "not the first profile, as if it were chosen").toHaveText("nightly runs is gone: choose another");
    await tab.getByRole("button", { name: "Save routine" }).click();
    await expect(tab.locator(".notice.failed")).toHaveText("Choose a profile for it to run on.");
    await tab.locator('[name="profile"]').selectOption({ label: "spare · opencode" });
    await tab.getByRole("button", { name: "Save routine" }).click();
    await expect(tab.locator(".editor")).toHaveCount(0);
    await expect(tab.locator(".notice"), "the refusal goes once the routine saves").toHaveText("");
    await expect(tab.locator(".routine-list li .chip")).toHaveText("spare");
    await expect(tab.locator(".when-words.failed")).toHaveCount(0);
  });

  await test.step("a bad cron line is said where the routine is listed", async () => {
    await tabView(page).getByRole("button", { name: "Edit" }).click();
    await tabView(page).locator('[name="preset"][value="cron"]').check();
    await tabView(page).locator('[name="cron"]').fill("70 7 * * *");
    await expect(tabView(page).locator(".preview.failed")).toContainText("is not between 0 and 59");
    await tabView(page).getByRole("button", { name: "Save routine" }).click();
    await expect(tabView(page).locator(".when-words.failed")).toContainText("is not between 0 and 59");
  });

  await test.step("a routine that comes due starts its run by itself, and its history shows how that run ended", async () => {
    const tab = tabView(page);
    const runs = tab.locator(".run-list li");
    const runsBefore = await runs.count();
    await tab.getByRole("button", { name: "Edit" }).click();
    await tab.locator('[name="cron"]').fill("* * * * *");
    await tab.getByRole("button", { name: "Save routine" }).click();
    await expect(tab.locator(".when-words.failed")).toHaveCount(0);
    const nextMinuteAndTheCheckAfterIt = 120_000;
    await expect(runs).toHaveCount(runsBefore + 1, { timeout: nextMinuteAndTheCheckAfterIt });
    await expect(runs.first().locator(".status")).toHaveText("done");
    await expect(tab.locator(".routine-list li .history .dot").last()).toHaveClass(/\bfinished\b/);
    await expect.poll(() => agentSaw().split("Read the newest e2e results.").length - 1).toBe(4);
    await tab.getByRole("switch", { name: "Switch off" }).click();
    await expect(tab.getByRole("switch", { name: "Switch on" })).not.toBeChecked();
  });

  const listedRuns = page.locator(".workspace > ul li", { hasText: "Check e2e results ·" });
  const runsFold = page.locator(".workspace .plugin-fold .section-toggle");
  const listedBefore = await listedRuns.count();

  await test.step("a routine that lets only its failed runs into the list keeps the others quiet in its fold in the sidebar", async () => {
    const tab = tabView(page);
    await tab.getByRole("button", { name: "Edit" }).click();
    await expect(tab.locator('[name="runsInList"]')).toHaveValue("every");
    await expect(tab.locator('[name="goal"]')).toBeHidden();
    await tab.locator('[name="runsInList"]').selectOption("failed");
    await expect(tab.locator(".editor")).toContainText("one that fails comes into the list and tells you.");
    await tab.getByRole("button", { name: "Save routine" }).click();
    await expect(tab.locator(".routine-list li .chip.list-rule")).toHaveText("Only failed runs come up");

    await tab.getByRole("button", { name: "Run now" }).click();
    await expect(runsFold).toHaveText("Check e2e results · 1");
    await expect.poll(() => agentSaw().split("Read the newest e2e results.").length - 1).toBe(5);
    await expect(tab.locator(".run-list li").first().locator(".status")).toHaveText("done");
    await expect(listedRuns).toHaveCount(listedBefore);

    await tab.getByRole("button", { name: "Edit" }).click();
    await tab.locator('[name="what"]').fill("FAIL The shop is down");
    await tab.getByRole("button", { name: "Save routine" }).click();
    await tab.getByRole("button", { name: "Run now" }).click();
    await expect(tab.locator(".run-list li").first().locator(".status")).toHaveText("failed");
    await expect(listedRuns).toHaveCount(listedBefore + 1);
    await expect(listedRuns.locator(".waiting-pill", { hasText: "Failed" })).toHaveCount(1);
    await expect(runsFold).toHaveText("Check e2e results · 1");
  });

  await test.step("a routine with a goal asks its run to report on it, brings up a run that said nothing of it, and past its last day says it ended", async () => {
    const tab = tabView(page);
    await tab.getByRole("button", { name: "Edit" }).click();
    await tab.locator('[name="runsInList"]').selectOption("goal");
    await expect(tab.locator('[name="goal"]')).toBeVisible();
    await tab.locator('[name="what"]').fill("Read the newest e2e results.");
    await tab.getByRole("button", { name: "Save routine" }).click();
    await expect(tab.locator(".notice.failed")).toHaveText("Write the goal a run has to meet to come into the list.");
    await tab.locator('[name="goal"]').fill("No e2e test fails");
    await tab.getByRole("button", { name: "Save routine" }).click();
    await expect(tab.locator(".routine-list li .chip.list-rule")).toHaveText("Comes up when the goal is met");

    await tab.getByRole("button", { name: "Run now" }).click();
    await expect.poll(agentSaw).toContain("The routine's goal: No e2e test fails");
    await expect(listedRuns).toHaveCount(listedBefore + 2);
    await expect(runsFold).toHaveText("Check e2e results · 1");

    const yesterday = new Date(Date.now() - 24 * 3_600_000);
    const lastDay = `${yesterday.getFullYear()}-${String(yesterday.getMonth() + 1).padStart(2, "0")}-${String(yesterday.getDate()).padStart(2, "0")}`;
    await tab.getByRole("button", { name: "Edit" }).click();
    await tab.locator('[name="until"]').fill(lastDay);
    await tab.getByRole("button", { name: "Save routine" }).click();
    await tab.getByRole("switch", { name: "Switch on" }).click();
    const month = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][yesterday.getMonth()];
    await expect(tab.locator(".when-words .ended")).toHaveText(`ended ${yesterday.getDate()} ${month}`);
    await expect(tab.locator(".when-words .countdown")).toHaveCount(0);
    await tab.getByRole("switch", { name: "Switch off" }).click();
  });

  await test.step("a run opens the conversation it started", async () => {
    const before = page.url();
    await tabView(page).locator(".run-list li button").first().click();
    await expect(page).not.toHaveURL(before);
    await expect(page.locator(".timeline:visible .message.user", { hasText: "Read the newest e2e results." })).toBeVisible();
  });

  await test.step("a run leaves a note with routine_note, and the routine's next run starts with it", async () => {
    await tabToggle(page).click();
    const tab = tabView(page);
    await expect(tab.locator(".routines h1")).toHaveText("Routines");
    await tab.getByRole("button", { name: "Edit" }).click();
    await tab.locator('[name="what"]').fill('CANVAS use_tool {"tool":"routine_note","input":{"text":"Two tests failed: login, checkout"}}');
    await tab.getByRole("button", { name: "Save routine" }).click();
    const doneRuns = tab.locator(".week .lane", { hasText: "Check e2e results" }).locator(".dot.finished");
    const doneBefore = await doneRuns.count();
    const promptsBeforeTheNote = agentSaw().length;
    await tab.getByRole("button", { name: "Run now" }).click();
    await expect(doneRuns, "the run that leaves the note has ended").toHaveCount(doneBefore + 1);
    expect(agentSaw().slice(promptsBeforeTheNote)).toContain("No earlier run of this routine left a note.");

    const promptsBeforeTheNext = agentSaw().length;
    await tab.getByRole("button", { name: "Run now" }).click();
    await expect
      .poll(() => agentSaw().slice(promptsBeforeTheNext))
      .toContain('left this note for the next one:\n\n> Two tests failed: login, checkout\n\nThis note is how its runs hand over.');
  });
});

test("in a room, Routines posts to the timeline tagging room agents, tracks answers, jumps to runs, and gives members a read-only view", async ({ page, browser }) => {
  const ava = host.admitPerson("Ava");
  const mia = host.admitPerson("Mia");
  const gus = host.admitPerson("Gus");

  await helpers().signIn(page, host);
  const profiles = await helpers().createProfile(page, "Builder", "", "", "opencode");
  await profiles.getByRole("button", { name: "Close" }).click();
  await helpers().createRoom(page, "Standup", ["Builder"]);

  for (const [person, role] of [["Ava", "Approver"], ["Mia", "Member"], ["Gus", "Guest"]] as const) {
    const people = await helpers().openRoomSettings(page, "Standup", "People");
    await people.getByRole("combobox", { name: "Add someone you let in before" }).selectOption({ label: person });
    await people.getByLabel(`Role of ${person}`).selectOption({ label: role });
    await expect(people.getByLabel(`Role of ${person}`)).toHaveValue(role.toLowerCase());
    await people.getByRole("button", { name: "Close" }).click();
  }

  const settings = await helpers().openRoomSettings(page, "Standup", "Plugins");
  await settings.getByRole("switch", { name: "Use Routines in this room" }).click();
  await expect(settings.getByRole("switch", { name: "Use Routines in this room" })).toBeChecked();
  await settings.getByRole("button", { name: "Close" }).click();

  const roomTab = (p: Page) => p.frameLocator(".canvas-panel:visible .canvas-frame.room-tab iframe");
  await tabToggle(page).click();
  await helpers().untilFramePainted(page, page.locator(".canvas-panel:visible .canvas-frame.room-tab iframe"));
  await expect(roomTab(page).getByText("Nothing runs in this room yet.")).toBeVisible();

  await roomTab(page).getByRole("button", { name: "New routine" }).click();
  await roomTab(page).locator('[name="name"]').fill("Morning room check");
  await roomTab(page).locator('[name="what"]').fill("SAY Room standup complete");
  await roomTab(page).locator('[name="outcome"]').fill("a short summary");
  await roomTab(page).getByRole("button", { name: "Save routine" }).click();
  await expect(roomTab(page).locator(".routine-list h3", { hasText: "Morning room check" })).toBeVisible();

  await roomTab(page).getByRole("button", { name: "Run now" }).click();
  const posted = page.locator(".room-timeline .room-entry").filter({ hasText: "Room standup complete" });
  await expect(posted).toBeVisible();
  await expect(posted.locator(".author .room-role-label")).toHaveText("Routines");
  await expect(roomTab(page).locator(".run-list .status").first()).toHaveText("done", { timeout: 20_000 });

  await roomTab(page).locator(".run-list li button").first().click();
  await expect(posted).toHaveClass(/highlighted/);

  const openAs = async (cookie: ReturnType<TestHost["admitPerson"]>["cookie"]) => {
    const context = await browser.newContext();
    await context.addCookies([cookie]);
    const p = await context.newPage();
    await p.goto(host.origin);
    await p.locator(".sidebar .rooms .room-card-name", { hasText: "Standup" }).click();
    await expect(p.getByRole("heading", { name: "# Standup" })).toBeVisible();
    return { context, page: p };
  };

  const asAva = await openAs(ava.cookie);
  const asMia = await openAs(mia.cookie);
  const asGus = await openAs(gus.cookie);
  try {
    // Approver can edit and run
    await tabToggle(asAva.page).click();
    await expect(roomTab(asAva.page).getByRole("button", { name: "Run now" })).toBeVisible();

    // Member sees read-only view
    await tabToggle(asMia.page).click();
    await expect(roomTab(asMia.page).locator(".pill.readonly")).toHaveText("View only");
    await expect(roomTab(asMia.page).getByRole("button", { name: "Run now" })).toHaveCount(0);
    await expect(roomTab(asMia.page).getByRole("button", { name: "New routine" })).toHaveCount(0);
    await roomTab(asMia.page).locator(".run-list li button").first().click();
    await expect(asMia.page.locator(".room-timeline .room-entry.highlighted")).toHaveCount(1);

    // Guest does not see Routines tab
    await expect(tabToggle(asGus.page)).toHaveCount(0);
  } finally {
    await asAva.context.close();
    await asMia.context.close();
    await asGus.context.close();
  }
});
