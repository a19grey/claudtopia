# Game mode (Agent Town)

Game mode is a second front end for CCAM: a hex map of every agent session on your machine, drawn as towns and buildings. It exists for people who run many sessions at once and need to see, in one glance, which one is waiting for them, and get to its terminal in one click.

It is a view. It reads the same sessions, agents and events as the rest of the dashboard, collects nothing new, and never answers a prompt for you.

![A town up close](../images/game-mode-town.jpg)

## Open it

- Sidebar: **Game Mode**, or go to `/game` (`http://localhost:4820/game` on a production build).
- `/game?demo=1` runs on built-in fake sessions, so you can try it before any hooks are installed.
- The start screen offers **Enter (music on)** and **Enter quietly**. The top-right buttons switch day/night, mute, and exit back to the dashboard.

## How to read the map

| You see | It means |
| --- | --- |
| A town | One repository. Git worktrees of a repo share its town. A folder that is not a repo is its own town. |
| A building | One session. A town shows up to six; a signpost (`+N`) lists the rest. |
| Building height and width | How much work the session has done, from its total cost: one floor, then more at $0.50, $3, $10 and $30. |
| Building colours and details | Unique to the session and stable, so you learn to recognise it. All buildings in a town share one of five styles. |
| Small outbuildings with carts | Subagents that are running now (up to three drawn, `+N` for more). |
| Smoke | Activity in the last 60 seconds. More events, more smoke. |
| Yellow `!` beacon | Blocked on a permission prompt. |
| Orange `?` beacon | Finished its turn and is waiting for your reply. |
| Red `×` beacon | Ended in an error. |
| Green flag | Finished in the last 24 hours. |
| Grey, mossy building | Quiet for more than a day. Sessions older than seven days leave the map but stay in search. |

The map is stable. A repo keeps its place and a session keeps its plot, so "the tall red one in the desert town" stays where you left it. The layout is saved in `~/.ccam/game-layout.json`.

Town names appear once you zoom in a little; session names appear a bit closer. Music follows the camera: one calm tune for the whole map, and each town style's own tune fades in when you close in on a town.

## Controls

| Input | Action |
| --- | --- |
| Drag, scroll or pinch | Pan and zoom |
| Click a building | Open its card |
| `H` or **Next beacon** | Fly to the session that has waited longest |
| `J` | Jump to the open session's terminal |
| `/` | Search sessions and repos, including ones no longer on the map |
| `Esc` | Close the card or search |

## Jumping to the terminal

The card's main button takes you to where the session runs. What it can do depends on the terminal.

| Terminal | What you get |
| --- | --- |
| [Warp](https://www.warp.dev) | **Jump to Warp** focuses the exact tab and pane. The same link appears as **Open in Warp** on session cards across the dashboard. |
| Anything else (iTerm2, Terminal.app, Ghostty, tmux, VS Code, ...) | **Open in CCAM** opens the session's page, and **Copy resume command** copies `cd -- <folder> && claude --resume <id>` to paste into any terminal. `J` opens the session page. |

Warp works because it sets `WARP_FOCUS_URL` (a `warp://session/<id>` link) in every pane. CCAM's hook handler forwards that value with each hook event and the server stores it on the session. This variable is not documented by Warp, so it may change; if a link stops working the button falls back to the session page.

Things to know:

- A session only gets a link once a hook has fired from inside Warp after you installed this version. Older sessions, imported history, and sessions from remote machines have none.
- The link is opened by the CCAM server on the machine it runs on. A dashboard in Docker or on another host cannot focus your local terminal.
- Only links of the form `warp://session/<id>` are accepted and opened.

Support for another terminal is one adapter in [`server/lib/terminal-focus.js`](../server/lib/terminal-focus.js): a `canFocus(session)` test and a `focus(session)` action. iTerm2 (`ITERM_SESSION_ID`) and tmux (`TMUX_PANE`) are the obvious next ones; the hook handler would need to forward those variables the same way.

## Score

Answering a waiting session earns coins: `50 + max(0, 50 − 0.8 × seconds it waited)`, so a fast answer is worth up to 100. Answers within 40 seconds of each other build a streak, up to ×4. Coins are awarded when a waiting session goes back to work, however you unblocked it. The score lives in your browser's local storage and goes nowhere.

## Customising

Pick a town's style in `~/.ccam/game-styles.json`, keyed by repo name or repo path:

```json
{
  "my-api": "neon",
  "/Users/me/code/website": "factory"
}
```

Styles: `factory`, `neon`, `tudor`, `desert`, `alpine`. Repos without an entry get a style from a hash of their name, so it never changes. Set `CCAM_GAME_DIR` to keep these two files somewhere other than `~/.ccam`.

## How it is built

- `client/src/game/`: `mapState.ts` turns sessions and agents into map state (pure and unit-tested), `world.ts` lays out the hex terrain, `styles.ts` paints the five styles, `engine.ts` is the canvas renderer (no React), `audio.ts` synthesises the music, `GameMode.tsx` is the page and HUD.
- `server/routes/game.js`: `POST /api/game/repos` (folder to repo), `GET /api/game/styles`, `GET`/`PUT /api/game/layout`, `POST /api/game/focus`.
- `server/lib/terminal-focus.js`: terminal adapters.
- Outside those files the change is small: one route, one sidebar entry, the `terminal_focus_url` column, and a few lines in the hook handler.

## Limits

- The Warp jump has been used on macOS only.
- Music and sound are generated in the browser and start only after you click **Enter**.
- A town shows six sessions. When it is full, a session that needs you takes the plot of the quietest one.
