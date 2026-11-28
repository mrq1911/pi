# pi for the DEC VT420

A simplified pi CLI built for a real DEC VT420 on a serial line, or anything that emulates one closely
(`xterm -ti vt420`). It runs the same `AgentSession` as `pi`: same tools, models, credentials, sessions,
`AGENTS.md`, skills and prompt templates, so sessions move freely between the two. Only the frontend is new.

![pi-vt420 finding and fixing a failing test, amber phosphor](media/pi-vt420.webp)

The start-up animation, then a local model finds why a test fails and fixes it, in
[vt420](https://github.com/mrq1911/vt420), the VT420 in a browser window.

```bash
./pi-vt420.sh                 # from the repository root
./pi-vt420.sh -c              # continue the latest session here
./pi-vt420.sh --baud 19200 "explain src/main.ts"
```

## Install

It needs git and Node 22.19 or later:

```bash
curl -fsSL https://raw.githubusercontent.com/mrq1911/pi/vt420/packages/coding-agent/src/experimental/vt420/install.sh | bash
```

`install.sh`, fetched on its own like that, clones the `vt420` branch into `~/.local/share/pi-vt420` (`PI_VT420_DIR`
for elsewhere) and goes on from there. It makes that checkout the default `pi`: it installs the dependencies
(`npm ci --ignore-scripts`), fetches the model catalog, links `pi` and `pi-vt420` in `~/.local/bin` to `pi-vt420.sh`,
and keeps an npm-installed pi reachable as `pi-classic`. From a checkout of your own, run it there instead:

```bash
git clone --branch vt420 https://github.com/mrq1911/pi.git ~/.local/share/pi-vt420
~/.local/share/pi-vt420/packages/coding-agent/src/experimental/vt420/install.sh
```

`pi-vt420-update` pulls the branch and runs the same steps again. In the fork, a nightly workflow
(`.github/workflows/vt420-sync.yml`) merges upstream `main` into `vt420` and pushes the merge only when the build,
`npm run check` and the vt420 tests pass; a failed merge opens an issue and leaves the branch as it was. Updating the
npm pi relinks `pi` to it, and `pi-vt420-update` puts it back.

## What it uses of the terminal

- **Start-up animation**, after the DEC animations on [vt100.net](https://vt100.net/dec/animation/): digits of π
  and DEC Technical symbols rain down a scrolling region (RI at the top margin), and the logo builds up from the
  bottom by pulling the region's bottom margin up a line at a time, the way xmas2 grows its tree. A DECSCNM flash
  marks the finished logo, a DECRARA band sweeps across it, and the tagline zooms in through DECDWL and DECDHL before
  the picture holds for a moment. Each frame ends with a DA1 request, and a frame goes out only while at most one
  other is unanswered, so line latency does not slow it down and it never gets more than a frame ahead of a terminal
  that is still drawing. It plays while the session loads; any key stops it, and `--no-intro` or `"intro": false`
  leaves it out.

  ![The start-up animation on a white phosphor VT420](media/intro-white.gif)

  Also in [green](media/intro-green.gif) and [amber](media/intro-amber.gif) phosphor. These are rendered from the
  frames the intro sends, played through the test emulator; a real terminal draws each frame as the bytes arrive.

- **Character sets**: G0 ASCII, G1 DEC Special Graphics, G2 DEC Technical, G3 DEC Supplemental or ISO Latin-1, reached
  with SO/SI, LS2/LS3 and SS2/SS3. Output is 7-bit clean; `--8bit` puts G3 in GR instead.
- **Special Graphics everywhere**: π prompt, boxes and tables in line drawing, ◆ bullets and a · ◆ heartbeat on a
  running tool, ▒ gauges, scan-line sparklines, control pictures (␍ ␌ ␋) for stray controls in tool output, and ␤
  marking typed newlines in the editor.
- **Soft font** (DECDLD): while the model works, the separator row shows a scope trace of four cells that says what
  goes on: a standing wave, swinging in place, while it reads what it was sent and nothing has come back yet, then,
  travelling half a cell a frame, a sine wave while it thinks, its voice while it writes, a square wave while a tool
  runs (`◆ Reading`, `◆ Thinking ∿∿ 12s`, `◆ Writing`, `◆ Running`), in the same column whichever word is before it.
  The glyphs, 10 by 16 dots each, go out at the start in pieces paced like frames, and again after `/redraw`; drawing
  one borrows G2 from DEC Technical for the frame. A terminal without soft fonts (DA1 without 7), an emulator, or a screen other than 80 by 24 gets the same
  traces in ⎺⎻─⎼⎽ scan lines, a cell a frame.
- **DEC Technical**: ↑ ↓ token counters, ≃ live speed estimates, √ and × tool results, ∴ thinking, Δ edits, ↑ reads,
  Greek and mathematics from model output, and multi-row Σ, ∫, √, brackets and braces from the composite pieces
  (`/charset`).
- **Unicode transliteration**: everything else maps to the nearest glyph (heavy and rounded box drawing, typographic
  quotes, accents stripped where the supplemental set lacks them) or is dropped (emoji). Nothing from a model or tool
  can emit a control sequence.
- **Line attributes**: DECDHL for the banner and level-1 headings, DECDWL for level-2 headings.
- **Host-writable status line** (DECSSDT/DECSASD) for the footer, right-aligned under the prompt: ↑↓ tokens the model took in fresh and gave out, and between
  them how much of the prompt the cache served (`↑12k »76% ↓1.2k`),
  generation speed in tok/s, ∴ thinking level, ▒ context used/max and the working directory (its last component when
  long). The model appears in the banner and in `/session`.
- **Rolling thinking**: collapsed thinking fills two rows as tokens arrive, and each time the lower one is full the
  terminal smooth-scrolls the pair up a line (DECSCLM for that one scroll, inside its own DECSTBM margins), so the
  latest tokens are always in view and the text rolls on like paper, the holes in both its margins feeding up with it.
  Emulators, which do not scroll smoothly, get the same two rows, jumping a line where the VT420 glides. The newest
  three words glow in bold. Once the model moves on, it settles on one line with how long it took, `∴ Thought for 1 min 32 sec`.
  Sessions do not record that, so in a resumed one it says how many tokens instead: the provider's count where it
  reports one, `∴ Thought for 1.2k tokens`, or else four characters to a token, `∴ Thought for ≃1.2k tokens`. PF3 shows
  all of it. Tool calls show their command on one line, line breaks and continuations joined, as much as fits, and
  their output a row a line, a long one cut at the edge; PF4 shows each call in full, the command with its line
  breaks and every argument, and up to 400 lines of its output, long ones wrapped.
  A call that ran a second or more says for how long beside its √ or ×, in a resumed session too. A stretch of
  thinking and calls with no text between folds into one line, `∴ 32 sec · > ↑ ↑ >× Δ   1m 05s`: how long it
  thought, the answer's thinking after it included, a glyph for each call in order, × on one that failed, and how long
  the calls ran. A stretch folds as soon as anything follows it. The one still going at the end folds only its oldest
  steps, a step being one reply's thinking and calls, as many as it takes for your latest message and all after it to
  fit on the screen, while the line above them lists them all, a call still going beating, · ◆, in its place;
  `"foldAfter": 3` in `vt420.json`, or `/fold 3`, keeps instead its latest three steps open, `0` none, and `/fold auto`
  goes back. While the model works its latest step stays open, and while that one only thinks, the step before it
  too, so what it is thinking about stays in view. Glyphs that do not fit go on beneath. The live view only ever scrolls up: what folds leaves its rows blank
  at the bottom, for what comes next to fill.
  F17 (`/fold`) unfolds them all and folds them again; PF3 and PF4 show thinking and calls in full where unfolded.
- **Bandwidth**: a diff renderer with relative cursor moves, IND/RI hardware scrolling inside DECSTBM margins, DCH to
  shift text that moved left within a line, ECH and DECFRA for long rules. A frame goes to a DEC terminal in
  pieces of 96 bytes at most, each ending with a DSR request (DA1 where the terminal ignores DSR), and pieces go out
  only while those unanswered come to 200 bytes at most, which a VT420's input buffer of 254 holds even while it
  glides, so even a page never runs ahead of the terminal while small frames still follow each other without a pause,
  whatever the line speed, the buffers on the way, and whether flow control comes back over ssh too late or not at
  all; emulators get whole frames paced the same way. Limited transmit, which holds the terminal's answers to 150
  characters a second, is lifted for the session (DECXRLM) and put back on exit. When answers stop coming, lost on
  the line or held up by Set-Up, Hold Screen or flow control, only a DA1 probe goes out, less often each time, until
  one is answered, so a held terminal never gets a backlog to wade through. XON/XOFF stays on, so Hold Screen works. On a terminal set to smooth scroll, scrolls of more than two lines jump: gliding through a page takes
  seconds, and what arrives meanwhile would overflow it. The terminal layer, character sets and renderer are
  `@mrq/vt420`, which zellij-vt420 shares, and the tests draw on its emulated VT420, `@mrq/vt420-emu`, both from
  [mrq1911/vt420](https://github.com/mrq1911/vt420); the tests put it behind a model of the serial line: at 38400 baud, with the 254-character input
  buffer, glides that hold input up and a host that never heeds XOFF, the rain and a long answer on a terminal set up
  as the factory sets it lose nothing.
- **Screen saver**: a model can work for hours, and a CRT keeps a picture it shows that long, so after ten minutes
  without a key the screen goes dark, on a VT400-class DEC terminal only: an emulator (zellij-vt420 included) or a
  terminal that does not say what it is gets none, whatever the setting. `progress`, the default, shows one line of
  how the work goes (`π Working 1h 05m · 41.2 tok/s`, `π Waiting for you`, and just `π` once the work is done) in
  another place every half minute; `matrix` rains down the words the model generates, the whole screen moving down a line at a time with
  the terminal's smooth scroll and each word entering its column last letter first, bright (now and then the next one
  or two as well), so it reads top to bottom as it falls, new words mostly starting beside a stream already falling,
  anywhere across the screen, so the rain clumps, with bright glints hopping three rows down a stream every sixth
  line, half again the rain's speed, so streams seem to overtake each other (smooth scroll stays on while it rains;
  each line costs at most what a VT420 set to XOFF at 128 takes in while it glides the one before, 128 bytes,
  checked against what the renderer wrote, with drops already falling getting their letters first and some bytes
  kept for the glints, so the glides follow each other without a pause; and no more than two lines are out at once,
  so a key wakes the screen a glide or two later), a lone π falling while the model works without writing, and the π
  line once all is done; `blank` shows nothing; `off` turns it off. Any key wakes the screen and does nothing else.
  `/screensaver matrix` keeps the mode and starts it at once, as plain `/screensaver` and `/screensaver 0` do;
  `/screensaver blank 5` keeps the mode and minutes in `vt420.json` (`"screensaver"`, `"screensaverMinutes"`) for next
  time.
- **Probing and restore**: DA1/DA2, DECRQSS, DECRQM, DECRQUPSS, DECRQDE and CPR decide what to use; the modes, status
  line type and designations found at startup are restored on exit.
- **Emulators**: a terminal that decodes UTF-8 (found by printing é as two bytes and reading the cursor back) gets the
  same glyphs as Unicode, since emulators rarely implement DEC Technical even when they claim it. `--encoding dec` or
  `--encoding utf8` overrides the detection. Most emulators also ignore double-width and double-height lines, which
  shows when the cursor, sent far right on a DECDWL line, passes the middle of the screen; there the banner, help
  titles and intro tagline go out letter-spaced in the same place, headings stay at normal size, and the OAuth device
  code stays plain. `--double-size on|off` overrides the detection. Terminals without a status line keep the footer
  on the bottom row, and ones without rectangle operations do without the shine. An emulator is never named after
  the DEC terminal its DA2 claims (zellij and xterm.js say VT100); under
  [vt420-term](https://github.com/mrq1911/vt420-term), which sets `VT420_TERM` (and `LC_VT420_TERM`, which ssh passes on
  where the server has `AcceptEnv LC_VT420_TERM`), the banner names the terminal at the end of the line, and where pi
  draws on an emulator in between, such as a zellij pane, the footer goes in the window title, π first, and its row
  to the transcript: vt420-term shows that title on the VT420's status line, over zellij's bar while zellij is in
  normal mode. Any other emulator gets the session's name, or else the directory, as its window title (or an
  extension's title), and the title it had before back on exit, from the terminal's title stack. Emulators, behind
  vt420-term too, also hear what the agent is doing, as stock pi tells them (OSC 7501: working, blocked on a dialog or a
  sign-in, done, failed), which zellij's inbox shows; a VT420 hears none of it, and `PI_PROGRAM_STATUS=0` turns it off. They also glow in a
  VT420 phosphor's colours, white by default as the browser emulator draws it, or green or amber (`--phosphor`,
  `"phosphor"`, `/phosphor`, which keeps the choice; `off` leaves the terminal's own), with the terminal's own colours
  back on exit; zellij keeps them for the pane.

## Keys

| Key | Action |
| --- | --- |
| Return | send; steer while working; a pasted one, the last line's too, is a new line |
| Do (F5 elsewhere) | queue a follow-up |
| Ctrl+J | new line |
| F6 Interrupt, F11 ESC | interrupt, close menus; messages queued for the run come back into the input, as in pi |
| F8 Cancel, Ctrl+C | clear input; twice to exit |
| F10 Exit, Ctrl+D | exit when the input is empty |
| F7 Resume, Left on an empty input | pick a session |
| Up on an empty input, with messages queued | the queued messages back in the input, to edit |
| F9 Main Screen, Select | back to the live view |
| F14 Additional Options | command menu |
| Help | keys and commands |
| F20 | Matrix rain at once, whatever the screen saver is set to, on a VT400-class terminal; any key ends it |
| PF1 / PF2 / PF3 / PF4 | thinking level / model / show thinking (`/thoughts`) / expand tool calls (`/expand`) |
| F17 | fold or unfold thinking and calls (`/fold`) |
| Prev Screen, Next Screen, Find | page the transcript, jump to the top |
| F19 (Shift+F7 elsewhere) | Up and Down scroll the transcript a line, and an emulator's mouse wheel three, until F19 again, which goes back to the live view (`/scroll`); selecting text meanwhile takes Shift on most emulators |
| F12 BS, F13 LF | start of line, delete word (as on VMS) |

Emacs control keys work in the editor. xterm's F13 to F20 (Shift with F1 to F8), which is how vt420-term passes
the LK401's F14 to F20, Help and Do on, count as those keys. Every binding can be changed in `~/.pi/agent/vt420.json`:

```json
{ "keys": { "app.interrupt": ["f11", "escape"] }, "baud": 19200, "statusLine": "auto" }
```

## Commands

`/help` (or `/hotkeys`), `/model [name]`, `/effort [level]` (or `/thinking`), `/new`, `/resume`, `/tree`, `/fork`, `/clone`,
`/import <file.jsonl>`,
`/compact [focus]`, `/session`, `/name [name]`, `/settings`, `/scoped-models`, `/login [provider]`,
`/logout [provider]`, `/trust`, `/copy`, `/share`, `/bug [what went wrong]`,
`/export [path]` (HTML, or JSONL for a `.jsonl` path), `/changelog`, `/reload`, `/charset`, `/redraw`,
`/fold`, `/thoughts`, `/expand` and `/scroll` (each `[on|off]`, as their keys switch them; `/fold auto|<steps>` sets
when stretches fold),
`/screensaver [off|blank|progress|matrix] [minutes]`, `/quit` (or `/q`). `/copy` uses OSC 52 on an emulator and the desktop
clipboard on a host that has one; a VT420 has neither. `/settings` has pi's settings that apply here (auto-compact,
steering and follow-up modes, thinking per model, transport, HTTP idle timeout, cache warming, images, skill commands,
project trust, telemetry) and the screen saver's; `/scoped-models` picks the models next-model goes through, at once
for the session and, with Save, for the next start. `/model` asks your own OpenAI-compatible servers (models.json)
which models they serve, for no tokens, and lists those first; the rest are marked not loaded, or offline when the
server is not running. `/effort` lists the model's thinking levels to pick from, `/effort high` sets one at once, and
PF1 goes on to the next. `/share` and `/bug` work as in pi (Radius, or a secret gist
through `gh`; the bug report's consents, upload or a zip in the current directory), with their progress on the
separator row, where interrupt cancels it.

Extension commands work as in pi, pi's own and yours (`--no-extensions` leaves yours out): they get the frontend's
lists, yes-or-no questions, one-line prompts, notices and the right of the separator row for their status, and appear in Tab
completion, the command menu and help, with skills as `/skill:name`. What needs pi's TUI components (widgets, custom
components) does nothing, as in RPC mode. `/llama` manages a llama.cpp router the same way, as a series of lists and
prompts with its progress on the separator row.

`/loop` runs a prompt again and again: `/loop 5m check the build` every five minutes (a run that
comes due while another turn runs waits for it; intervals in `s`, `m`, `h` and `d`, as `/loop 1d` or `/loop 2h30m`,
kept to the wall clock, so a machine that slept through runs makes one on waking and keeps the time of day),
`/loop keep the tests green` again as each run ends, the model choosing the wait before the next, up to 30 days, or
ending the loop with a `loop_next` tool that is only active meanwhile. `/loop`
shows what loops, `/loop stop` ends it, and so does interrupting a run. While it loops, the right of the separator row
says for how long, `∞ 12m`. Its runs show in the transcript, and come back with Up, as the `/loop` that sent them, in
a resumed session too.

`/goal make the tests pass and keep the build green` keeps the model at one task until it is done, after opencode's
`/goal`: each time the model would stop, a reviewer, the same model asked once more over the same conversation, checks
it against the objective and believes only what the conversation shows (command output, test results, files), not the
model saying it is done. If it is met the goal ends (`Goal met: …`); if not, the model goes on with what the reviewer
found missing and the next step, a notice saying so; if the model needs the user, or the user asks it to stop, the
goal pauses. It also pauses after 50 rounds, after three rounds that called no tools or drew the same complaint,
and when a run is interrupted. `/goal` shows it, `/goal pause`, `/goal resume` (50 more rounds) and `/goal clear`
do what they say, and the right of the separator row shows the round, `⇒ 3/50`. Nothing goes into the system prompt or
the tools: the goal talks to the model in hidden notes, the kickoff and one per round, and the reviewer's request is
the model's last one with the question after it, so a prompt cache serves all but the question. The goal is kept in
the session, per branch, and shows as the `/goal` typed, in a resumed session too. It is the package
[@mrq/pi-goal](https://github.com/mrq1911/pi-goal), built in here; `install.sh` installs it for the npm pi as well
(`pi install npm:@mrq/pi-goal` does it for any pi), and an installed copy takes the built-in one's place.

`/loop` is an extension (`extensions/loop.ts`) that `install.sh` links into `~/.pi/agent/extensions`, so the npm pi
loads it too, as it does `/rename`, another name for `/name`, for fingers trained on other agents.
[pi-subagents](https://github.com/nicobailon/pi-subagents) starts its children on a built pi, which pi-vt420's source
checkout is not, so `pi-vt420.sh` points it at the npm pi behind `pi-classic` (1.2 or later), unless
`PI_SUBAGENTS_PI_CODING_AGENT_PACKAGE_ROOT` already names one.
Left alone, local models say what they are doing only in their thinking, which rolls by and folds away, so pi-vt420
(not the npm pi) keeps them talking: a rule in the system prompt asks for a short sentence when the model starts
something new, finds something or changes plan, and since small models forget a rule that far back, a note at the end
of the request repeats it where they decide what to do next, on the prompt until the first reply (say what you are
going to do) and on the latest tool result after three replies in a row without a word. Only that request carries the
note; the session and the transcript never show it.
Prompt templates and `/skill:name` work as in pi. `!cmd` runs a shell command; `!!cmd` keeps its output out of the context.

`/login` prints the sign-in address or device code (the code in double-height letters) for another device and
reads keys or pasted codes from the keyboard.

## Terminal setup

VT420 Set-Up, saved:

| Screen | Setting | Why |
|---|---|---|
| Communications | Transmit 38400, Receive=Transmit | The serial port's speed; both ends must match |
| | 8 bits, no parity, 1 stop bit | |
| | Data Leads Only | With Modem Control and no DSR from the other end the terminal stops sending and lights Wait |
| | XOFF at 128 | Takes in a whole line of the screen saver's rain while it glides; at 64 the rain stutters. No XOFF also disables Hold Screen |
| | Unlimited Transmit | pi lifts Limited Transmit for its session anyway (DECXRLM); Unlimited lets the shell outside it answer at full speed too |
| | Local echo off, Auto Answerback off | |
| Display | Jump Scroll | pi turns smooth scroll on only where it glides (thinking, rain) and jumps long scrolls; with Smooth set, a shell's output glides too, slowly |
| | 80 columns, 24 lines | `--columns 132`, `--lines 36\|48` switch for a session |
| | 6 pages of 24 lines | One page as tall as the screen, which pi draws on; a 48-line screen needs 3 pages of 48 (36: 4 of 36), or its lower lines stay blank |
| | Status line: any | pi makes it host-writable and puts it back on exit |
| | Dark screen | pi turns reverse video off while the screen saver runs anyway |
| General | VT400 mode, 7-bit controls | pi sets 7-bit controls itself |
| | Terminal ID VT420 | How pi knows it; another one shows as "VT400-class terminal" |
| | User Defined Keys Locked | pi and zellij-vt420 use the keys as the terminal sends them; locked, nothing printed to the screen can reprogram Shift+F6 to F20 |
| | User-preferred supplemental: DEC or ISO Latin-1 | pi asks which |
| Global | One session | The XOFF points above are a single session's |

- A serial login: `agetty -L 38400,19200 ttyUSB0 vt420`; Break at the login prompt steps down to 19200. The line
  speed is read with `stty` on serial ports and over ssh from a client on one; elsewhere `--baud` sets it, for the
  animation and timeouts. Pacing does not need it.
- Pacing keeps the terminal from overflowing on its own, and a serial port that honours XOFF itself keeps the screen
  saver's rain gliding: with `ixon`, an FTDI adapter stops in the chip, a character after the terminal asks. ssh
  clears `ixon` on the tty it runs on, so set it again once logged in through it (`stty -F /dev/ttyUSB0 ixon`). An
  FTDI adapter's `latency_timer` of 1 ms instead of 16 gets answers and keys to the host sooner; a udev rule keeps it:
  `ACTION=="add", SUBSYSTEM=="usb-serial", DRIVER=="ftdi_sio", ATTR{latency_timer}="1"`.
- `--columns 132` and `--lines 36|48` switch the terminal (DECSCPP/DECSNLS) and switch back on exit; the page size
  stays as Set-Up has it.

## Not included

Themes, images, the mouse beyond the wheel in scroll mode, and extension widgets, headers, footers and custom components. Use `pi` for those; the
sessions are shared.
