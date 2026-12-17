# Routines

A [Mirador](https://github.com/getmirador/mirador) plugin that runs a prompt in a workspace or a room on a schedule you set.

![Each run is a conversation of its own, waiting in the sidebar once it's done](screenshots/runs-in-the-sidebar.png)

In a workspace, each routine is a name, a profile, what the agent should do, what you want to be able to see when it ends, and when it
runs: weekdays, every day, chosen days at a time, every few hours, or a cron line. It runs on the profile's model and
effort, or on ones of its own, chosen from those the profile's agent offers. When one is due, Mirador starts a fresh
conversation for it in the workspace, which works on the message and then waits for you like any other: a *Done* mark
in the sidebar, a notification, a place in the phone app. Workspace routine definitions export and import through Mirador's
**Settings › Export and import** (Plugin API 39), remapping profiles by name and leaving local run history behind.

A routine that runs often can keep its runs out of the way. Under **Runs in the list**, *Only failed runs* keeps each
run in a fold of the routine's own in the workspace's sidebar, where it works quietly: no notification, no *Done*
mark. A run that fails comes into the list and tells you. *When the goal is met, or it fails* also takes a goal, such as
"the flight costs less than 300 EUR": the run's agent says whether the goal is met with the `routine_goal` tool, and
a run that meets it comes into the list. A run that asks you something, or that you write in, comes into the list too.
**Run until** sets a last day: the routine stops after it, whatever came of its runs, and a later day starts it again
from then.

Each run hands over to the next with a note. Before it ends, the run's agent leaves one with the `routine_note` tool:
what it found, and what the next run should compare with or pick up, in at most 4000 characters. The next run's first
message carries the note, quoted under the run that left it, so a morning triage can say what changed since yesterday
without looking for yesterday's conversation, which you may have deleted. Only the newest note is kept: a run that
leaves none, say one that failed, passes on the note it got, and deleting the routine deletes its note.

A run is judged on the turn it ends. One whose agent ends its turn to wait for a background job is judged then, so in
goal mode it comes into the list early when it hasn't said anything of the goal yet. A run on a profile that turns
Routines off, or in a sandbox Routines isn't let into, can't reach `routine_goal`, so it comes into the list as one that
said nothing; nor can it reach `routine_note`, so it leaves the note it got for the next run.

In a room (enable **Routines** in **Room Settings → Plugins**), each routine posts to the room timeline on schedule, tagging the room agents you choose—or posting a plain scheduled message with no agents tagged—so everyone in the room sees the run and its thread. The room's owner and approvers can add, edit, skip, and run routines; collaborators and members see the **Routines** tab read-only and can jump straight to any run's message in the room.

Slots missed while the Mac slept come back as one run, so a
weekday routine set for 09:00 runs once on Monday morning, not five times. A routine switched back on, or given a new
schedule, starts from then: the slots that passed meanwhile don't run.

The workspace's **Routines** tab opens on the week: a row for each routine, with the runs of the last two days as dots
coloured by how they ended and the coming runs as rings, against a line that marks now. Below it are the routines, each
counting down to its next run with its last runs beside it, ready to switch off, edit or start now, and the recent
runs. **Skip next** steps over a routine's coming run, say after you started one by hand: the countdown moves on to the
run after, and **Don't skip** puts it back. Click a run, in the list or in the week, to open the conversation it
started. An empty tab offers a few routines to start from.

![The week of runs, past and coming, the routines counting down to their next run, and the recent runs](screenshots/routines-and-runs.png)

![Editing a routine: the profile and model, what to do, the end result you want and when it runs](screenshots/routine-editor.png)

## Develop

    bun install
    bun run test          # the schedule and the plugin's work
    bun run typecheck
    scripts/e2e.sh        # the tab in a Mirador test host from MIRADOR_DIR, with Mirador's Playwright

`MIRADOR_DIR` is Mirador's checkout, by default `../visualized-claude-sessions`; run `bun install` there first. The
specs install a copy of the plugin, so a Mirador that links this checkout never runs a test's copy.
`MIRADOR_SCREENSHOTS=1 scripts/e2e.sh e2e/screenshots.spec.ts` retakes the pictures in `screenshots/`.

Try it in your own Mirador:

    ln -s "$PWD" ~/.mirador/plugins/routines

Mirador loads it from its next start (`⌘⇧R` in a conversation on this computer).
