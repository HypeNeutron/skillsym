# Changelog

## 0.5.0 — 2026-12-24

### Added
- **`skillsym clean [--dry-run] [-y]`** removes what skills and libraries deleted outside skillsym left behind: ghost skills, ghost libraries (skills with a snapshot stay as real copies) and, after a separate question, broken links other tools made. It saves the skill list under `backups/<time>/clean/` first, changes nothing on a drive or share that is not connected, and refuses when every skill stored in the hub is gone.

### Changed
- **`check` can newly fail** (exit 1): when a remembered library folder is gone, even with no skills left in it, and when a skill stored in the hub has lost its hub folder, even if no agent uses it (listed under `GHOST`). Both passed before.
- **A drive or share that is not connected no longer fails `check`.** Its libraries and skills are shown as not available, with the advice to reconnect it. `status --json` adds `ghosts`, `libraries.unreachableLibraries` and `unreachable` on entries.
- `status` recommends `skillsym clean` for ghost skills and deleted libraries, instead of `remove` or `sync`; so does `watch` for ghost skills. For a library skill that only lost its hub link, `watch` names `add <library> --link`.
- **`sync` leaves skills on a drive or share that is not connected alone**: it lists them as `NOT AVAILABLE` and exits 0, and no longer offers to drop them. `watch` does not report them. `sync --json` adds `unreachable`.
- `add <library> --link` takes a same-named skill over from a library that is not connected only when the content is the same (the library moved); otherwise it skips the skill. It no longer forgets a library that is not connected.
- **`update`, `import` and `eject` leave skills on a drive or share that is not connected alone.** `update` lists them as `NOT AVAILABLE` (exit 0; `unreachable` in `--json`) and updates the rest, and does not look for another origin while the folder a skill was copied from is away; `import` skips them, and `eject` keeps their links and exits 1 (outcome `unreachable`).
- `lib unlink` still uses the snapshots when the library is not connected, but says that later edits there are not included instead of calling the library gone. `--json` adds `unreachable`.
- `list`, `lib` and `open` say "not available" instead of "missing" or "NOT FOUND" for a drive or share that is not connected. `list --json` and `lib --json` add `unreachable`.

### Fixed
- `status`, `sync`, `add`, `remove`, `list`, `lib`, `update`, `import`, `eject` and `assign` no longer crash on a library or hub skill on an offline network share.
- Commands that update an agent's `skills.json`, such as `remove` and `sync`, no longer drop the skills of a library that is only not connected.
- `status` lists a hub skill no agent uses whose folder is on a drive or share that is not connected; `status --json` adds `unreachable`.
- `add <repository>` no longer replaces a hub skill whose folder is on a drive that is not connected, and `remove` of one moves its hub link to backups instead of leaving it behind.
- `update` no longer replaces a hub skill whose folder is on a drive that is not connected with a fresh copy, and `import` no longer takes an agent's copy for a new skill then.
- `assign` no longer leaves an unrecorded link behind when the skill cannot be read, and no longer reports a `--link` skill as linked when its library is not there and the agent's `skills.json` cannot take it.
- **`add <library> --link` on Windows stops when the library is on a network share** (`LIBRARY_ON_NETWORK`): Windows links cannot lead there, so the skills were registered but no linked agent could read them. Copy the library instead, or link it from a mapped drive for `antigravity` only, which needs no links. `assign` gives the same reason. A library that an earlier version linked from a `\\server\share` path can now be taken out with `lib unlink`, `lib rm` or `remove`.
- A `--link` skill whose hub link is missing is no longer reported as a deleted hub folder, and `add <library> --link` now re-creates the link instead of answering "Already linked".

## 0.4.1 — 2026-12-05

### Fixed
- **`open` and `config open` on Windows**: removed `windowsHide: true` when spawning Explorer and GUI editors (`$VISUAL`/`$EDITOR`), so windows open visibly instead of staying hidden.
- **`sync` ghost-skill conflict order**: when both a hub skill folder and an owned link are missing, `planSync` now reports `hub-skill-missing` before `missing-owned` so `watch`/`sync` does not try to restore a link to a deleted hub folder.
- **`watch` restore-before-sync covered-agent churn**: `watch` now restores deleted owned links before running `sync`, avoiding extra link/unlink churn on covered agents (such as Cursor or Gemini reading a shared folder).
- **`watch` multi-skill `skills-json` remove hint**: when restoring a deleted `skills-json` entry covering multiple skills, the printed `skillsym remove` hint now separates skill names with spaces instead of commas.

## 0.4.0 — 2026-12-03

### Added
- **`watch` detects and repairs drift** (not only new skills): it watches the hub, each installed agent's skills folder and the `skills-json` files, runs a full check every `--interval` seconds (default 600; `0` = off), and prints one line per event: `fixed`, `needs you` (once while the problem lasts) and `resolved`. A link skillsym created and you deleted is put back, with a hint: `fixed <skill> -> <agent>: link was deleted, re-linked (to stop using <skill> in <agent>: skillsym remove <skill> -a <agent>)`. `--report-only` changes nothing and reports repairs as `needs you` lines.
- **`watch` log, state file and status line**: without a terminal, watch appends ISO-timestamped lines to `<hub>/watch.log` (rotated to `watch.log.1` past 1 MB; `--log <file>` / `--log -`) and keeps `<hub>/watch.json` (removed on a clean stop). `skillsym status` starts with `watch: running since 09:12 · last check 2 min ago · 1 needs you (see <log>)` or `watch: not running (last check 3 h ago)`; `status --json` has `watch`. `check` exit codes are unchanged.
- **`skillsym open` forms and `skillsym config open`**: open the hub's skills folder, a skill, an agent's skills folder (`-a`) or `config.json`; without a terminal, or with `--json`, they only print the path. Tab completes `config open`.

### Changed
- **`watch` puts back links you delete by hand** while the skill is still assigned; 0.3.0 left them alone. To stop using a skill in an agent, run `skillsym remove <skill> -a <agent>`, or use `watch --report-only`.
- **`watch` prints different lines** (`watching`, `fixed`, `needs you`, `resolved`, each with a time). Scripts that read the old lines need updating.
- `skillsym open` without a name opens the hub's skills folder; it used to exit 2.
- `sync -y` exits 1 when the only problem is a ghost skill on `antigravity`.
- `list` and `status` text ends with a hint about `open`, and `status` starts with a `watch:` line while `watch` is running, or after it was killed without a clean stop. `--json` has no hint.
- On Windows, an editor that is a `.cmd` or `.bat` file (such as `EDITOR=code`) is no longer started; `open` and `config open` use Explorer instead, and `import` prints the merge folder without opening it. Point `EDITOR` at an `.exe` to keep using the editor.

### Fixed
- **`sync` reports skills-json ghosts**: a registered skill whose hub folder was deleted is now reported as a conflict for `antigravity` (skills-json delivery) too, like for folder agents, instead of silently; `sync -y` exits 1 and lists every agent.
- **Security: `$VISUAL`/`$EDITOR` is no longer started through a shell.** In 0.1.0, 0.2.0 and 0.3.0, `open`, and `import` when it opens a merge folder, passed the folder path through a shell, so a crafted path could run a command. Editors now start directly, with the path as one argument. Upgrading is recommended.
- `watch` finishes a check that is still running before it exits, so nothing changes after it has stopped.

## 0.3.0 — 2026-12-02

### Added
- **`agy` is short for `antigravity`** wherever `-a` takes agent ids; manifests and output keep `antigravity`. Every `-a` help line now lists the built-in ids.
- **Progress while `update` and `add <owner/repo>` work**: a terminal now shows `Checking N skills…` and one `fetching <source> …` / `fetched <source> (1.4s)` pair per repository cloned, fetched or pulled, on stderr. Piped output, `--json` and stdout are unchanged. The core exposes this as an `onProgress` option (`ProgressEvent`).

### Fixed
- **Ghost skills** (registered, but the hub folder was deleted outside skillsym): `status`/`check` reported them as synced for `antigravity` (skills-json); they are now `dangling` (with advice to restore the folder or `skillsym remove` the skill, not to `sync`) and `check` exits 1. `list` marks them `(missing)` (`missing: true` in `--json`), and `open` explains the folder is missing instead of opening another folder (Windows opened Documents). `skillsym remove <name>` cleans them up.
- `watch` no longer leaves a signal listener behind when it stops.

### Changed
- **`check` exits 1 for ghost skills** (registered skills whose hub folder was deleted), which it used to report as synced for `antigravity`.
- `-p, --project` messages no longer promise a version; project-level skills stay on the Roadmap.

## 0.2.0 — 2026-12-01

### Added
- **Skills created directly in the hub**: `status` and `check` list hub folders that are not in the manifest as "Not registered" (`check` exits 1, `--json` has `unregistered`); `assign` registers such a folder in place and links it. Loose files, `.`/`tmp*` folders, folders without `SKILL.md` and invalid names are ignored; a `SKILL.md` `name:` that differs from the folder is reported and never registered.
- **`newSkills.agents` in `config.json`**: `sync` registers new hub skills and links them to these agents (`"*"` = every installed agent). When unset, interactive `sync` asks which agents should get each new skill and can save the answer; `-y`, `--json` and non-interactive runs only report and exit 1.
- **`skillsym watch [-a agents]`**: watches the hub's skills folder, registers and links new skills 2 seconds after changes settle (one sync at start), never asks, and retries when another command holds the hub. README has login snippets for Task Scheduler, launchd and systemd.
- **`skills-json` delivery & built-in `antigravity` agent**: `antigravity` delivers skills via `<hub>/antigravity-skills.json` (grouped by source folder with `include_only`, including real library parent paths for `--link` skills) and a single `inherits` reference in `~/.gemini/config/skills.json`, preserving user entries and supporting `assign`, `status`, `check`, `sync`, `remove`, `import`, `lib`, and `eject`.
- **Built-in `gemini` agent**: Gemini CLI (`~/.gemini/skills`, `alsoReads: ["~/.agents/skills"]`), detected when `~/.gemini/skills` exists.
- **Configurable `delivery` and `skillsJsonPath`**: custom agents in `config.json` can set `"delivery": "skills-json"` and `"skillsJsonPath"`.
- **`skillsym migrate`**: guided migration (with backups) from legacy `config.json` `gemini` overrides, owned junctions in `~/.gemini/config/skills`, and broad `skills.json` entries to built-in `antigravity`.
- **GitHub & git remotes (`add owner/repo [-s skill]`)**: add or attach skills from `owner/repo[@ref]`, GitHub `/tree/<ref>/<subpath>` URLs, and git URLs into `<hub>/remotes/`, filter skills with `-s`, and keep existing agent assignments when attaching tracking to hub skills.
- **`skillsym update [skill...] [--dry-run]`**: explicitly fetch and update GitHub-tracked and local-git skills with backups before every overwrite, local-edit conflict detection (`overwrite` / `keep`), `upstream-missing` safety, and automatic `skills-json` refresh (`status` and `check` stay 100% offline).
- **Automatic origin discovery**: `add`, `import`, and lazy backfill in `update` auto-detect upstream URLs/subpaths from `~/.agents/.skill-lock.json` (`npx skills`), `SKILL.md` frontmatter (`repository`), and local git `origin` remotes; local `.git` repos without an `origin` remain `local-only` unless local source files changed.
- **Orchestrator watch-and-diff (`upstreams[]`)**: `skillsym add <repo> [-s <skill>] --upstream <orchestrator>` (plus automatic discovery from nested `_archive/*/SKILL.md` folders, leaving `NOTICE.md` attribution untouched) watches upstream repos without ever altering adapted orchestrator files; `skillsym update` diffs scoped subpaths and offers `[m] mark-reviewed` / `--mark-reviewed`.

### Changed
- **`check` exits 1 when the hub has unregistered skill folders** (see "Skills created directly in the hub" above). A script or CI job that passed with 0.1.0 can now fail until those folders are registered or removed.

### Fixed
- **Concurrent commands could lose a change**: the hub lock could delete another process's live lock while reclaiming one left by an exited process, so two commands wrote `manifest.json` at once (seen as a skill missing after parallel `add`s, all exiting 0). Locks now carry a token, stale locks are reclaimed under a guard only if unchanged, and a process releases only its own lock.
- **Local git sources reached through a symlink or a Windows short name** (`/var` on macOS, `RUNNER~1`) got a wrong `subpath` (`../../…`); it now comes from `git rev-parse --show-prefix`.

### Releases
- npm publishing runs from GitHub Actions on a `v*` tag, with npm trusted publishing and provenance, behind the `npm-publish` environment (see RELEASING.md).

## 0.1.0 — 2026-11-02

First release: the command line tool.

### Added

- **Hub**: one folder (`~/.skillsym`, or `SKILLSYM_HOME`) holds every skill; a manifest records which agents each
  skill is assigned to, and a state file records every link skillsym created.
- **Agents**: built-in Claude Code, Codex, Cursor and the shared `~/.agents/skills` folder; add agents with
  `config add`, or add and override them in the hub's `config.json`. An agent that already reads another agent's folder (Cursor) gets no second link.
- **Giving back part of it**: `eject <skill...>` and `eject -a <agents>` turn only those links into real copies of
  the latest hub version.
- **Commands**: `init`, `add`, `assign`, `list`, `status`, `check`, `sync`, `import`, `remove`, `config`, `open`, `lib`, `eject`.
- **Short name**: a global install also provides `ssym`, the same command as `skillsym`.
- **Links**: junctions on Windows (no administrator rights or Developer Mode), symlinks on macOS and Linux.
- **Drift**: `status` / `check` group links by status and show what needs attention and a count (`--all` lists every
  link; `--only`, names and `-a` narrow it); they classify every link (synced, covered, missing, dangling, replaced, blocked,
  orphaned, duplicate, source-missing) and list unmanaged skills; `sync` repairs what it can and asks about the rest
  (adopt, restore, fork, drop), for everything or only the skills and agents you name.
- **Libraries**: `lib` lists them by folder name; `lib open`, `lib unlink` (keep the skills) and `lib rm`.
- **Tab completion**: `completion <powershell|bash|zsh>` prints a script for commands, skill names, agents and statuses.
- **Help**: `skillsym <command> -h` shows each command's options and examples.
- **Choosing**: `import` and `eject` take skill names and `-a`; `list -a` shows one agent's skills. Names may be patterns
  (`'gcp-*'`). A command refuses an option it does not act on.
- **Import**: brings skills already in agents' folders into the hub; identical copies merge automatically, and for
  copies that differ you keep one, keep both, or merge with git-style markers (`import --continue` / `--abort`).
- **Your own library**: `add <folder>` copies every skill in a folder of skills; `add <folder> --link` links to it so
  the library stays the source of truth (re-run to add new skills or follow a moved library). A skill already in the
  hub with the same content switches to the library, keeping its agents; one that differs is reported and left alone. `add --link` warns when the library is not in git, and the hub keeps the
  latest snapshot of each `--link` skill, which `sync` can restore if the library is deleted.
- **Safety**: backups before every overwrite; never touches files skillsym did not create (including those of
  `npx skills`); warns when the hub or a library is in a cloud-synced folder; warns about `SKILL.md` files with a BOM.
- **Prompts**: Enter skips, `q` skips the rest, Ctrl+C cancels without applying any answer; `-y` never asks.
- `--dry-run` for every command that changes files, `--json` everywhere, exit codes 0 / 1 / 2.
- No network calls, no telemetry.

### Known limitations

- Tested with Claude Code, Codex and Cursor on Windows. On macOS and Linux the link handling is tested in CI, but
  not yet with the agents themselves; reports are welcome.
- Cursor loads skills only when it starts: restart it after changing a skill.
- Agents that do not follow links cannot read skills skillsym links to them, though `status` shows `synced`. Antigravity
  CLI 1.4.12 on Windows ignores junctions; `eject -a <agent>` gives it real copies, which skillsym no longer manages.
- User-level skills only; project-level skills (`-p`) arrive in v0.2.
