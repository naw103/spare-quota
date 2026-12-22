# spare-quota

Let background AI work use only the part of your weekly plan allowance that would otherwise expire unused.

Subscription plans for Claude and ChatGPT give you a weekly usage limit that resets. Whatever you haven't used by the reset is gone. spare-quota forecasts how much of this week your own pace will use, and lets the work you opt in (a long goal, an overnight routine, a queue of chores) spend only what is forecast to go unused, less a 10% safety margin. Your own work keeps what your normal pace needs.

It works in **Claude Code** (as a plugin) and in the **Codex CLI** (as hooks plus a small command), from the same core. It makes no network calls and never reads your login.

spare-quota is an independent project, not affiliated with or endorsed by Anthropic or OpenAI.

## Who it's for

- You're on a Claude or ChatGPT plan with a weekly limit, and some weeks end with part of it unused.
- You have work you'd happily hand to an agent in the background, if only it couldn't eat into the quota you need for your own work.
- You'd rather it pace itself over the week than burn everything in one afternoon.

It does nothing for API-key billing: no limit resets there, so nothing is spare, and spare-quota stays quiet. A goal started before the first reply showed that is cleared with the opt-in.

## In 30 seconds

- **The spare.** spare-quota forecasts how much of your weekly limit your own pace will leave unused at the reset. From 10% unused, there is spare.
- **Spend only that.** `/spare-quota start <goal>` (in Codex, `spare-quota codex start <goal>`) lets the session work toward the goal on the spare alone, less a 10% margin, paced evenly over the rest of the week.
- **Or set your own limit.** `/spare-quota start up to 60%: <goal>` runs toward a total weekly use you choose, spare or not, paced so it reaches it no sooner than the reset.
- **Holds.** At its cap or your limit, background work pauses and picks up again later. What you type yourself still goes through, except at the stop line (and the 5 hour ceiling, where that limit is reported).
- **None of the week lost.** In the last 5 hours before the reset, a spare run may use the week up to the stop line (99% by default).
- **Opt-in only.** Sessions that didn't opt in are never paused, and what runs use is kept out of the pace the forecast learns.

## Requirements

- **A plan with a weekly limit that resets**, such as a Claude or ChatGPT plan.
- **Claude Code**, for the plugin. Tested on Claude Code 2.1.310; older versions haven't been checked.
- **Codex CLI** with hooks, for the Codex adapter. Tested on codex-cli 0.165.0 and 0.178.0.
- **Node 22.18 or newer**, for the Codex adapter only: it runs the TypeScript directly, with no build step and no dependencies to install. The Claude Code plugin needs no Node of its own.

## Install in Claude Code

From a shell:

```
claude plugin install spare-quota --marketplace naw103/spare-quota
```

This adds this repository as a plugin marketplace and installs the plugin from it, for your user (`--scope project` or `--scope local` installs it for one project instead). Start a new Claude Code session afterwards: a session loads plugins when it starts. If the install says its options aren't set yet, that's fine: each has a default (see Configuration).

Or, inside a Claude Code session, run `/plugin`, add the marketplace `naw103/spare-quota`, and install `spare-quota` from it. In the desktop app: click + next to the prompt box, then Plugins, Add marketplace with `naw103/spare-quota`, then Add plugin.

To try it from a copy on disk without installing: `claude --plugin-dir /path/to/spare-quota`.

To check it's working, run `/spare-quota status` in a session that has had at least one reply. It shows your weekly figures and the cap a run would get.

To remove it: `claude plugin uninstall spare-quota`, then `claude plugin marketplace remove spare-quota` to drop the marketplace too. Its store (opt-ins and shared figures) stays in `plugins/store/` in your Claude config folder (`~/.claude` unless you set `CLAUDE_CONFIG_DIR`), in files named `spare-quota_*.json`; delete them to remove it completely.

## Install in the Codex CLI

1. Get the code. Clone this repository somewhere you keep tools:

   ```
   git clone https://github.com/naw103/spare-quota.git ~/tools/spare-quota
   ```

2. Optionally put the command on your path, so you can type `spare-quota` (the steps below use the full path, which always works):

   ```
   mkdir -p ~/.local/bin && ln -s ~/tools/spare-quota/codex/spare-quota ~/.local/bin/spare-quota
   ```

3. Set the stop line and print the hook entries:

   ```
   ~/tools/spare-quota/codex/spare-quota codex install
   ```

   In a terminal it asks for the stop line (90 to 100, Enter for 99); elsewhere pass `--stop-at N`, or it keeps the one saved (99 the first time). It saves the stop line in spare-quota's own store (`~/.spare-quota/codex.json`) and writes nothing in `~/.codex`.

4. Add the printed entries to `~/.codex/hooks.json`, merging them with any hooks already there. There are three: `UserPromptSubmit`, `PreToolUse` and `Stop`, each running `codex/spare-quota codex hook <event>` from where you cloned it.

5. In Codex, run `/hooks` and trust the three spare-quota entries. Codex runs a new or changed hook only after you trust it.

To check it's working, ask Codex to run `~/tools/spare-quota/codex/spare-quota codex status` once the session has had a reply.

To remove it: delete the three entries from `~/.codex/hooks.json`, then the clone, `~/.spare-quota/` and the `~/.local/bin/spare-quota` link if you made one.

The Codex app started from the Dock gives hooks a bare `PATH` (`/usr/bin:/bin:/usr/sbin:/sbin`), without Homebrew or a version manager. So when `node` isn't on the `PATH`, the launcher also looks in `/opt/homebrew/bin`, `/usr/local/bin`, `~/.volta/bin`, `~/.local/bin` and `~/.nvm/versions/node/*/bin`, and otherwise says so and exits 127.

## Configuration

**Claude Code.** With `/plugin configure spare-quota@spare-quota` in a session, `claude plugin configure spare-quota@spare-quota` from a shell (it lists them; to set one there, pipe its value as a string: `echo '{"stopAt": "95"}' | claude plugin configure spare-quota@spare-quota --values-stdin`), or under `pluginConfigs` in your settings. `claude plugin install` also takes `--config key=value`.

| Setting | Default | What it does |
| --- | --- | --- |
| `showHint` | on | The spare line above the prompt and its footer label. |
| `spread` | on | The even pace, or the even share per 5 hour window where that limit is reported. Off, only the cap and the stop line hold a run, and a limit you set is used as fast as the work goes. |
| `stopAt` | 99 | The stop line in the last 5 hours before the weekly reset, from 90 to 100. A step can run slightly past it: if paid extra usage is on, 100 risks paying for that overshoot. |
| `renewWeekly` | on | A run renews for each new week until the session is turned off. Off, it ends at the weekly reset. |

**Codex.** The stop line is set by `spare-quota codex install` (run it again to change it). `spare-quota codex start` takes `--no-spread` to turn off the even pace, which is saved like Claude Code's `spread` setting: later runs keep it until `start --spread` turns it back on. `--no-renew` ends the run for that session at the weekly reset. `SPARE_QUOTA_STORE` moves the store from `~/.spare-quota/codex.json`; set it where Codex starts too, or the hooks and the command use different stores.

## How it decides what's spare

- **Forecast.** For each weekly limit, the forecast blends your usual week (learned from your past weeks) with this week's own pace, and projects where you will be at the reset.
- **Unused.** 100% minus that forecast. Spare exists from 10% unused.
- **The cap.** When a run starts, its cap is frozen at: what you have used now + what is forecast unused - 10%. For example, at 40% used and on pace for 60%, 40% is forecast unused, and the cap is 40 + 40 - 10 = **70%**. The 10% margin covers forecast error and a busier than usual week.
- **Frozen, and only ever raised.** A cap never falls while a run is on: background use raises your measured pace, and a recomputed cap would keep shrinking. It may rise: every 5 hours (or at each 5 hour window's first check, where that limit is reported), and on every start or join, the cap goes up to what a fresh run would get now, if that is higher, and the run says so.
- **Several weekly limits** (for example a model-specific one): each gets its own cap and the tightest one wins. If any of them has under 10% spare, there is no spare. A weekly limit first reported while a run is on is capped from then, as a run starting then would cap it (your limit, if you set one): with too little spare, background work pauses at once, and stays paused on that limit until its reset, its last 5 hours included, as a start then would have been refused. Each limit's endgame, pace and windows run to its own reset, so a week that resets in two hours never releases the margin on one with days left. The run renews at the earliest reset.
- **Several accounts.** A tool that lends Claude Code other accounts' allowance, such as Claude Graft, can answer a conversation from another account. Each account has its own week, told apart by when it resets: its own figures, pace and run. A conversation that moves follows the account now answering it, joining its run or starting one from its spare, and the run it left goes on for the sessions still there. Two accounts whose weeks reset within 10 minutes of each other read as one. A fresh session, while more than one account is known, waits for its own figures of a week still running before it sets a cap, as the shared ones may be another account's; its own 5 hour window still holds it meanwhile, until that window resets.
- **Even pace** (on by default). A run may have used only its share of the spare so far: its allowance climbs steadily from where the weekly limit stood when the run started to the cap, reached as the last 5 hours of the week begin, plus one point of headroom. Ahead of that line, it pauses until the line catches up, and says when: `Spare run paused until 6:00 PM to keep your week even.` Your own use counts too, so a busy day of yours holds background work back. For example, 30% spare and 60 hours left gives one point every 2 hours.
- **Accounts that report a 5 hour limit** (Claude no longer reports one; Codex may) pace per window instead. The spare is split evenly over the 5 hour windows left, each frozen at its first check: share = (cap - used now) / windows left, a share left unused rolling into later windows. Background work also stops at 70% of the current 5 hour window (the **5 hour ceiling**), so you are never locked out of it. A 5 hour figure is dropped a day after its reset, so a limit that goes away stops counting.
- **The endgame: none of the week is lost.** In the last 5 hours before the weekly reset, nothing is left to save the spare for, so a run may use the weekly limit, and any 5 hour window, up to the **stop line**: 99% by default, a setting from 90 to 100. The even pace no longer applies. A run that reached its cap earlier pauses until then, and picks up again. A step can run slightly past the line, so 99 rather than 100 keeps that overshoot from spilling into paid extra usage if you have it on.
- **Releasing the margin earlier.** The 10% margin shouldn't be stranded if your week turns out as forecast, and 5 hours may not be enough to use it. So over the 24 hours before the endgame, the cap rises steadily to 10 points under the stop line (89% by default). The frozen cap itself isn't changed: this is worked out at each check. Where a 5 hour limit is reported, spare-quota instead learns how far one full window moves your weekly figure: it pairs the rises of the two limits, and trusts the figure from 20 points of 5 hour use. Once it knows, the cap rises before the endgame whenever holding back would leave more than the remaining windows could use, so the week can still reach the stop line. For example, at 70% used, with a window worth 8 points, 3 windows left and the stop line at 99, the cap is 99 - 8 × 2 = 83%. The current window may then take at least what the later windows couldn't reach.
- **Weekly renewal** (on by default). The cap is a share of one week, so it expires at the weekly reset, but the run doesn't end there: it renews for the new week, until the session is turned off. Its caps, start marks and spare used are frozen again from the new week's first figures (early in a week the forecast rests mostly on your usual week), and the even pace starts over. If under 10% of the new week is forecast unused, the run waits and looks again every 5 hours. A stop still in force from before the reset holds the renewal too, typed prompts included: the 5 hour window at its ceiling, or another weekly limit (a model's week that resets later) at the stop line. It goes on once that clears. Sessions renewing at the same moment end up in one run: its id comes from the new week's reset time. So starting late in a week doesn't lose the spare of the weeks after it.
- **A limit you set.** `start up to 60%: <goal>` runs a goal even when no spare is forecast, for a week that burns fast and a big task you want spread out. The limit is total weekly use, the number you see, not the run's own share. The run paces evenly over the time left, so weekly use reaches the limit no sooner than the reset. Each weekly limit is capped there, the fullest one leading. It holds background work hard: never raised, not released by the margin or the endgame, and once weekly use reaches it, from the run or from you, the run's own work waits. Your own typing can take weekly use past it. It stays under the stop line, and it ends with the week: at the reset the run renews on spare alone. Starting it says what the forecast expects of you, and that the run can use quota you will need yourself. A plain `start` is unchanged, refusal included.
- **Your pace stays yours.** What runs use is left out of the pace the forecast learns, so background work never makes your normal week look busier.
- **The first weeks.** The forecast learns your usual week as weeks reset. Until then it assumes 50%, and the 10% margin covers that.

Only percentages are used: no plan names, token counts or dollar amounts.

## Using it in Claude Code

The plugin is one hooks module, `hooks/register.tsx`, that runs inside Claude Code, so `claude plugin details` lists no skills, agents or hooks for it. It reads the rate-limit figures each reply carries, and in a session you opted in it can stop a turn, hold a prompt, set `/goal` and send "continue" when a pause ends. To see whether a `/goal` is met it searches the session's own transcript with a local `grep`.

While 10% or more of your week is forecast to go unused, one line shows above the prompt:

> 40% of your weekly limit will go unused. Start background work with /spare-quota start to use up to 70%.

It draws alongside any band beneath it. A band drawn above it that does not pass the drawing on hides it, so a short label in the footer beside the session's modes says it too: `40% spare: /spare-quota start`. Once a day, across all your sessions, the hint is also a dim transcript line, which every surface shows. The `showHint` setting turns all three off.

| Command | What it does |
| --- | --- |
| `/spare-quota start` | Opts this session in and freezes the cap. Refused under 10% unused. A second session joins the first run's cap. With goals queued, starts the first of them. |
| `/spare-quota start <goal condition>` | The same, and also sets Claude Code's `/goal` with the condition, so Claude keeps working until it is met. |
| `/spare-quota start up to <n>%[: <goal condition>]` | Runs toward a limit you set, spare forecast or not. Refused at or below what is used, or if it isn't a percentage from 1 to 100. Queued goals run under it. |
| `/spare-quota` or `/spare-quota status` | The cap a run would set and the current figures, without starting anything. |
| `/spare-quota off` | Takes this session out of the run, and stops its weekly renewal. |
| `/spare-quota resume` | Checks a paused run again now. |
| `/spare-quota queue <goal>` | Adds a goal to this session's queue. When the current goal is met, the next one becomes the goal under the same run and cap, and `/goal` starts it. The run ends for "goal met" only once the queue is empty. |
| `/spare-quota queue` | Lists the queue. `queue remove <n>` takes one out, `queue clear` empties it. The queue stays when the session is turned off. |

An opted-in session shows `Spare run: up to 70% weekly` (in the footer, `Spare run: up to 70%`), or why it is paused. Sessions that did not opt in are never paused.

There is one run per account. A limit set in one session replaces a live run of other terms, and the sessions in it follow and are told. A plain `start` doesn't join a live limit run on its own, as that would spend past the spare without being asked: it says how to join, with `start up to <n>%`. A plain `start` in a session already in a limit run, or still waiting for its first figures, keeps that limit; `off` and then a plain `start` go back to spare alone. If another session's plain `start` replaces the run in the same week while yours is held by a limit under the stop line, your session stops and says so, as a spare run's cap can rise past that limit. From the next week your limit has ended anyway, and the session renews on spare.

### What happens at a limit

spare-quota checks at the start of each turn and before each model request of an opted-in session. At or past a limit, it stops the running turn at that step and refuses new prompts in that session that you didn't type, with the reason. What you type yourself goes through everything but the stop line and the 5 hour ceiling (see Your own prompts below).

- **Ahead of the even pace, or past this window's share** (where a 5 hour limit is reported): the run pauses until the time it names, then resumes by itself, sending "continue" if the pause cut a turn short or a goal is set. Only background work waits, so what you type goes through (see below).
- **5 hour ceiling** (where a 5 hour limit is reported): the same, until that window resets, and prompts wait too.
- **Weekly cap, or your limit:** the run pauses until the last 5 hours before the weekly reset (or until the cap rises, see Releasing the margin earlier), then resumes by itself, up to the stop line; a limit run waits for the reset. Your own prompts still go through. At the stop line it pauses until the reset, and your prompts wait too.
- **Weekly reset:** the run renews for the new week, a goal included, and a routine with no goal too. Until a reply of the new week brings its figures the session goes on (one step at most, at the very start of a week); a pause that cut a turn short sends "continue" so that reply comes. If that reply carries no figures, background work waits until one does, and what you type goes through. Under 10% of the new week unused, it waits and looks again every 5 hours. With `renewWeekly` off, the run ends at the reset instead, and the session refuses prompts until `/spare-quota off`.
- **Goal met:** with goals queued, the next one takes over (`Goal met. Next queued goal: ...`). Otherwise the run ends for this session and reports what it used, for example `Goal done using 18% of spare budget (5% of your weekly limit).`

**Your own prompts.** A prompt you type, in the terminal, the desktop app or through Remote Control, runs during a pace pause, at the weekly cap and at your limit, and its turn is not cut until its reply ends, even when it takes weekly use past the cap or the limit. The first time one goes past the cap or your limit, a line says so: `Your prompt runs; background work stays held at your 60% limit.` What the session does by itself still waits: a goal's continuation is cut at its next step, and a schedule, another session's message, a notification, an SDK host's prompt or spare-quota's own "continue" is refused. The engine stamps where each prompt came from, so this rests on no guessing at the text. What you use in a turn you typed counts as yours, not the run's, held or not; a goal's work after its reply ends is the run's again. Two holds stop you too. At the stop line, typed prompts wait and a typed turn that reaches it is cut, as past it use can spill into paid extra usage; `off` lets the session work again. The 5 hour ceiling, where that limit is reported, also holds typed prompts.

**A restart keeps the opt-in.** Each session's opt-in, limit and queued goals are kept in the plugin store under its session id, and restored when that session starts again, so a goal that survives a restart in the transcript is still held to its cap. A restart starts no work by itself: a session that was running waits for its next turn, a pause keeps its time, and a run that expired meanwhile renews from the next figures. `/spare-quota off` removes the opt-in and keeps any queued goals. Entries untouched for a month go, and are never restored. If the session id changes under a running process (a new conversation), what it held for the old one is dropped first, and the new one's own entry is restored.

While a run is paused, `/goal` does not start turns of its own. A cut turn leaves the goal set and idle, and "continue" picks it up again. So the goal stays set through a pause.

### Scheduled routines

A routine opts in by starting its prompt with `/spare-quota start <goal condition>`, the goal on the first line:

```
/spare-quota start every item in inbox.md has a triage label
Read inbox.md and label each item: urgent, this week, or someday.
```

The first line becomes the goal. The lines after it are recorded for Claude as the brief, then `/goal` starts the work. A routine's fresh session has no usage figures before its first reply, so the cap is set from that reply's figures. If even then there is no spare, the turn is cut with the reason.

This works in sessions that stay open after a command: interactive ones and Claude Desktop's scheduled tasks. `claude -p` exits as soon as a slash command finishes, so in print mode `/spare-quota start` opts in but no goal turn starts.

### Where the figures come from

From the rate-limit figures each reply from Claude carries, shared between your sessions through the plugin's store, so a fresh session sees what the others saw. Each session merges its figures into the shared ones per limit, and a later reset replaces an older window. Within a window the higher figure stands, so a session holding older figures can't pull the shared ones down. Use can still go down mid-week (a credit, or a reset that keeps its time): figures fresh from a reply that read more than 5 points lower replace the shared ones, the week's pace starts over from them so the old peak never becomes the week's final, and a run's marks and cap move down with them, keeping the room it had.

## Using it in Codex

Run these inside a Codex session, with `!` in the TUI or by asking Codex to run them. The command reads `CODEX_THREAD_ID`, which Codex sets for the commands it runs; `--session <id>` names a session from anywhere else. Commands write spare-quota's store in `~/.spare-quota`, outside Codex's workspace, so one that Codex runs in its sandbox can't, and says so: let Codex run it outside the sandbox, or run it in a terminal with `--session <id>`. The hooks aren't sandboxed.

| Command | What it does |
| --- | --- |
| `spare-quota codex start [goal]` | Opts the session in and freezes the cap (refused under 10% unused). A second session joins the first's cap. With no goal and goals queued, starts the first of them. `--no-spread` turns off the even pace, for later runs too, until `--spread`; `--no-renew` ends the run for this session at the weekly reset instead of renewing it. |
| `spare-quota codex start up to <n>%[: goal]` | Runs toward a limit you set, spare forecast or not, as in Claude Code. |
| `spare-quota codex status` | The cap a run would set and the current figures. |
| `spare-quota codex off` | Takes the session out of the run, and stops its weekly renewal. |
| `spare-quota codex resume` | Checks a paused run again. |
| `spare-quota codex queue [goal \| clear \| remove <n>]` | Adds a goal to the session's queue, or lists, clears or edits it, as in Claude Code. |

The hooks apply the same rules as in Claude Code:

- **UserPromptSubmit** refuses a new prompt while the run is paused, waiting or ended, with the reason. During a pace pause, at the weekly cap and at your limit, it lets through what you type: anything but the goal's own continuation, as Codex sends no other prompt by itself. At the stop line it refuses that too. What a turn you type uses is yours, the one that starts a goal's work included; the run's use starts with the goal's first continuation.
- **PreToolUse** denies tool calls past the cap or the ceiling, so the turn winds down. The turn you typed runs its tools through the same holds, until its Stop.
- **Stop** keeps a goal going while spare remains: it blocks the stop and Codex continues with "Keep working toward the spare run goal: ...". This goal is spare-quota's own, not Codex's `/goal`, so that continuation asks Codex to end its reply with the line `SPARE GOAL MET` once the goal is met. Only a reply whose last line is exactly that counts (a mention elsewhere doesn't), and a reply that meets the goal while reaching a limit still counts as done. With goals queued, Stop continues with the next one as the prompt; with none, the run ends with what it used. After 100 continuations it ends regardless, a renewal's continuations included.

A Codex hook cannot start a turn by itself, so after a pause, or a weekly reset that found the run paused, send "continue" (or anything) once it can go on: the messages say so. A goal running across the reset goes on by itself, as its next reply brings the new week's figures.

### Where the figures come from

Codex writes its rate-limit figures to its local session logs (`~/.codex/sessions/**/*.jsonl`, in `token_count` events). That format is undocumented, so spare-quota reads it defensively, read-only. Each session's hooks read its log from where the previous hook stopped, so every usage event is seen however much output comes between them. A log met without that place to start from (a new session, or a log replaced or rewritten) is read backward from its end until every limit the run caps has been seen, the 5 hours before its newest usage event are covered, so a 5 hour window still running is never missed, and so is the week before it for weekly limits whose window still runs (a model's week not used since). A line is a usage event by its structure, never by its text. Hooks of a session that never opted in don't read its log, and the store keeps no log content: where a log was read to is marked by a digest. Each limit is taken from the newest event that names it, the later one when two share a timestamp. If the newest event carries no limits (API-key use) or limits in a shape spare-quota doesn't know (the format changed), older figures no longer stand: spare-quota fails quiet, with no spare shown and nothing blocked. It never reads `~/.codex/auth.json`, and it keeps its own state in `~/.spare-quota/codex.json` (`SPARE_QUOTA_STORE` moves it).

## Limits worth knowing

- **It's a forecast.** The cap rests on your past weeks and this week's pace so far. A week much busier than usual can still run short; the 10% margin and the even pace make that less likely, not impossible. If you need the room, `off` stops background work at once.
- **Usage is only known in total.** spare-quota counts what rises while an opted-in session is mid-turn on background work as the run's, and never what rises while it sits idle or runs a turn you typed. If you work in another session at the same moment as a run's turn, that use is counted as the run's too.
- **A step can overshoot.** Checks run before each model request, so one step can take use slightly past a cap or the stop line.
- **Claude Code sessions share state through the plugin store, which has no lock.** So each session reads the shared run again right before writing and merges it with its own: marks and counted use only rise, so a rise is never counted twice, and what a run counts never exceeds what its limits actually rose. Within one session, checks run one at a time. A write by another session that lands between that last read and the write can still be lost: most often its activity mark, which its next check writes again.
- **A reply without limits doesn't turn the checks off.** A session whose replies have carried plan limits is judged by the shared figures through any reply that carries none. Only a session that never had any (API-key use) goes unjudged. If its replies stop carrying them for good, it sees only what other sessions report.
- **A session runs the plugin version it started with.** Sessions in the Claude app load plugins when they start, and reload them on change only with `CLAUDE_CODE_PLUGIN_DIR_WATCH=1` set. So each build carries a code version and records the highest one seen in the shared store. A session running an older build than that writes nothing shared, holds any spare run it's in, and says it needs a restart or reload.
- **Each Codex hook starts Node.** So every tool call in every Codex session, opted in or not, pays for one Node start with the TypeScript loaded: about a quarter second of CPU.
- **The Codex adapter depends on an undocumented log format.** If Codex changes it, spare-quota stops seeing figures and fails quiet (nothing shown, nothing blocked) until it is updated.
- **The Codex adapter locks its store**, so its hooks and commands take turns, and work never runs without the lock. If the lock can't be had within 5 seconds, a hook judges nothing that time (nothing blocked) and a command says to try again. A lock left by a process that died is cleared; one whose owner can't be read (damaged, or its process died while taking it) is cleared once it is 30 seconds old. Only one process clears a stale lock at a time, and a process only ever releases its own.

## Development

```
node --test 'test/*.spec.ts'
claude plugin test .
claude plugin validate .
```

`npm test` runs the first two, so it needs the `claude` CLI on your `PATH`. There are no packages to install. `tsconfig.json` extends Claude Code's plugin type declarations in `.claude-plugin/types/`, which aren't committed (Claude Code 2.1.345 wrote them when it loaded the plugin from this folder; `claude plugin test` and `claude -p` don't); without them an editor can't type-check `hooks/` and `tests/`, but the tests still run.

`core/` is plain TypeScript with no tool-specific code: forecast, caps, runs, the session state machine and the messages. `hooks/register.tsx` is the Claude Code adapter, `codex/` the Codex one. `test/` holds the core and Codex tests (Node's runner), and `tests/` the Claude Code plugin tests.

Issues and pull requests are welcome at [github.com/naw103/spare-quota](https://github.com/naw103/spare-quota).

## License

MIT, Copyright (c) 2026 Nick Woodhead. See [LICENSE](LICENSE).
