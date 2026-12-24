/** What `skillsym <command> -h` prints. A test checks each one against the options the command accepts. */
export const COMMAND_HELP: Record<string, string> = {
  init: `Usage: skillsym init [name]

Create a SKILL.md template to fill in, in ./<name>, or here without a name. Nothing goes into the hub yet.

Examples:
  skillsym init my-skill
  skillsym add my-skill -a claude     Next step: put it in the hub and link it`,

  add: `Usage: skillsym add <path|owner/repo> [options]

Copy a skill, local library folder, or GitHub/git repository into the hub. For GitHub/git sources or libraries, every
skill under it is added unless filtered with -s. Local libraries stay untouched; remote repositories are cached in the
hub for \`skillsym update\`.

Options:
  -a, --agent <ids>  Also link it into these agents; '*' = every installed agent
                     ids: claude, codex, cursor, gemini, antigravity (agy), universal
  -s, --skill <name> Only add matching skill(s) from a repository or library (supports '*', '?')
  --all              Same as -a '*'
  --link             Link the hub to your library (or remote cache) instead of copying, so it stays the source of truth
  --upstream <skill> Watch this repo for an existing orchestrator skill (never overwrites its files)
  -dr, --dry-run     Preview adding from a remote repository or library
  -y, --yes          Accepted; add never asks

Examples:
  skillsym add ./my-skill -a claude,codex
  skillsym add vercel-labs/skills -s find-skills -a claude,antigravity
  skillsym add mattpocock/skills --upstream plan-pipeline
  skillsym add ~/my-skills --dry-run
  skillsym add ~/my-skills --link -a claude`,

  assign: `Usage: skillsym assign <skill...> -a <agents> [options]

Link skills that are in the hub into agents' skills folders. An agent that already sees the skill through another
agent's folder gets no second link.

Options:
  -a, --agent <ids>  Agents, comma-separated or repeated; '*' = every installed agent
                     ids: claude, codex, cursor, gemini, antigravity (agy), universal
  -s, --skill <name> Skill names, instead of listing them first; '*' = every skill in the hub
  --all              Every skill; to every installed agent, unless -a names some
  -y, --yes          Accepted; assign never asks

Names may be patterns: * means any characters, ? one. Keep the quotes, or bash and zsh replace * with file names.

Examples:
  skillsym assign research -a claude,codex
  skillsym assign 'gcp-*' -a claude
  skillsym assign '*' -a codex
  skillsym assign --all -a codex
  skillsym assign --all`,

  list: `Usage: skillsym list [options]     (or: skillsym ls)

List the skills in the hub, their agents, and where linked skills come from.

Options:
  -a, --agent <ids>  Only skills assigned to these agents
                     ids: claude, codex, cursor, gemini, antigravity (agy), universal

Examples:
  skillsym list
  skillsym list -a codex`,

  open: `Usage: skillsym open [<skill>] [-a <agent>]

Print a folder and open it: in $VISUAL or $EDITOR, or your file manager if neither is set. Without a terminal, or
with --json, it only prints the path.

  open                    The hub's skills folder
  open <skill>            The skill's hub folder. A --link skill opens in your library, where it really lives
  open -a <agent>         The agent's skills folder (a skills-json agent: the folder holding its skills.json)
  open <skill> -a <agent> The agent's folder with that skill's entry selected in your file manager

Options:
  -a, --agent <id>   One agent only (a list or '*' is refused)
                     ids: claude, codex, cursor, gemini, antigravity (agy), universal

Examples:
  skillsym open
  skillsym open research
  skillsym open -a claude
  skillsym open research -a codex`,

  status: `Usage: skillsym status [skill...] [options]

Show links by status: what needs attention, unmanaged skills, news from linked libraries, and a count.

Options:
  --all              Also list links that are fine, every unmanaged skill, and your libraries
  --only <states>    Only these statuses, comma-separated
  -a, --agent <ids>  Only these agents
                     ids: claude, codex, cursor, gemini, antigravity (agy), universal
  -s, --skill <name> Skill names, instead of listing them first

Names may be patterns: * means any characters, ? one. Keep the quotes.

Statuses:
  synced          Our link is in place
  covered         The agent already sees the skill through another agent's folder
  missing         Assigned, but nothing is there          sync links it, or asks if our link was removed
  dangling        Our link points at nothing              sync re-links it
  replaced        Something replaced our link             sync re-links an identical copy, asks about a different one
  blocked         Holds something skillsym didn't create  use import
  orphaned        Our link is no longer assigned          sync removes it
  duplicate       The agent also loads it from elsewhere  sync removes this link
  source-missing  A --link skill's library is gone        sync asks
  unmanaged       A skill skillsym does not manage        use import

Examples:
  skillsym status
  skillsym status --all
  skillsym status --only missing,replaced
  skillsym status --only unmanaged
  skillsym status 'gcp-*' -a codex --all`,

  check: `Usage: skillsym check [skill...] [options]

Same as status, for CI and scripts: exits 0 if everything asked about is in sync, 1 if not.

Options:
  --all              Also list links that are fine, and the name of every unmanaged skill
  --only <states>    Only these statuses, comma-separated (skillsym status -h lists them)
  -a, --agent <ids>  Only these agents
                     ids: claude, codex, cursor, gemini, antigravity (agy), universal
  -s, --skill <name> Skill names, instead of listing them first

Examples:
  skillsym check
  skillsym check research -a claude`,

  sync: `Usage: skillsym sync [skill...] [options]

Make the agents' folders match the manifest. Fixes what it can decide alone and asks about the rest; run it twice
and the second run changes nothing. Questions: Enter skips one, q skips the rest, Ctrl+C cancels.

A folder you created directly in the hub's skills folder is a new skill: sync registers it and links it to the agents
in config.json's newSkills.agents ("*" = every installed agent). If that is not set, sync asks which agents should
get it; with -y or without a terminal it only reports the folder and exits 1.

Options:
  -a, --agent <ids>  Only these agents
                     ids: claude, codex, cursor, gemini, antigravity (agy), universal
  -s, --skill <name> Skill names, instead of listing them first
  -dr, --dry-run     Show what would change; change nothing
  -y, --yes          Never ask: conflicts and new hub skills are reported and left alone

Names may be patterns: * means any characters, ? one. Keep the quotes.

Examples:
  skillsym sync --dry-run
  skillsym sync
  skillsym sync web-tools
  skillsym sync 'gcp-*' -a codex`,

  update: `Usage: skillsym update [skill...] [options]

Fetch and update GitHub-tracked and git-backed skills in the hub. Backs up existing hub copies before replacing
them, leaves locally edited skills alone until confirmed, and never deletes skills removed upstream.

Options:
  -s, --skill <name> Skill names or patterns, instead of listing them first
  --all              Every skill in the hub (default)
  -dr, --dry-run     Check for upstream updates without modifying hub skills
  --mark-reviewed    Mark watched orchestrator upstream changes as reviewed without prompting
  -y, --yes          Never ask: locally edited conflicts and upstream changes are reported and left untouched

Names may be patterns: * means any characters, ? one. Keep the quotes.

Examples:
  skillsym update --dry-run
  skillsym update
  skillsym update find-skills
  skillsym update 'gcp-*'`,

  import: `Usage: skillsym import [skill...] [options]

Move skills found in agents' folders into the hub: originals are backed up and replaced by links. Identical copies
merge by themselves. For copies that differ you choose: keep one, keep both, or merge with git-style markers.

Options:
  -a, --agent <ids>  Only copies in these agents' folders; other agents' copies are not compared or touched
                     ids: claude, codex, cursor, gemini, antigravity (agy), universal
  -s, --skill <name> Skill names, instead of listing them first
  -dr, --dry-run     Show what would change; change nothing
  -y, --yes          Never ask: copies that differ are reported and left alone
  --continue         Finish an open merge, after editing it
  --abort            Drop an open merge; the agents' copies were never changed

Names may be patterns: * means any characters, ? one. Keep the quotes.

Examples:
  skillsym import --dry-run
  skillsym import
  skillsym import research -a claude
  skillsym import 'gcp-*'
  skillsym import --continue`,

  clean: `Usage: skillsym clean [options]

Find what skills and libraries deleted outside skillsym left behind, say why each counts as a leftover, ask once, and
clean. The skill list is saved under <hub>/backups first. Nothing on a drive or share that is not connected is touched.

  ghost skill          Its folder in the hub is gone: it leaves the hub and every agent
  ghost library        Its folder is gone: skills with a snapshot stay as real copies, the others are removed
  foreign broken link  A link another tool made that points to nothing: only the link is deleted, after its own question

If two or more skills are stored in the hub and all of them are gone, nothing is changed: the hub was more likely moved.
Exit codes: 0 done or nothing to clean, 1 you said no or an item changed meanwhile, 2 an item failed or refused.

Options:
  -dr, --dry-run     Show what would be cleaned; change nothing
  -y, --yes          Do not ask first; links other tools made are listed and left

Examples:
  skillsym clean --dry-run
  skillsym clean`,

  remove: `Usage: skillsym remove <skill...> [options]     (or: skillsym rm)

With -a: those agents lose the skill, and it stays in the hub. Without -a: every agent loses it and it leaves the
hub, asking first; the hub copy moves to backups, and a linked library is never touched.

To leave an agent a real copy instead, use skillsym eject.

Options:
  -a, --agent <ids>  Only unassign these agents
                     ids: claude, codex, cursor, gemini, antigravity (agy), universal
  -s, --skill <name> Skill names, instead of listing them first; '*' = every skill in the hub
  --all              Every skill in the hub (same as -s '*')
  -dr, --dry-run     Show what would change; change nothing
  -y, --yes          Do not ask first

Names may be patterns: * means any characters, ? one. Keep the quotes.

Examples:
  skillsym remove research -a codex
  skillsym remove research --dry-run
  skillsym remove 'test-*' -a claude`,

  eject: `Usage: skillsym eject [skill...] [options]

Replace links with real copies of the latest hub version, so agents keep working without skillsym. Asks first.

With no names and no -a, every link: you stop using skillsym, and the hub stays until you delete it. With names or
-a, only those links, and everything else stays managed; a skill no agent uses afterwards leaves the hub, with its
copy in backups.

Options:
  -a, --agent <ids>  Only these agents' links
                     ids: claude, codex, cursor, gemini, antigravity (agy), universal
  -s, --skill <name> Skill names, instead of listing them first
  -dr, --dry-run     Show what would change; change nothing
  -y, --yes          Do not ask first

Names may be patterns: * means any characters, ? one. Keep the quotes.

Examples:
  skillsym eject --dry-run
  skillsym eject research -a claude
  skillsym eject -a gemini`,

  lib: `Usage: skillsym lib [open|unlink|rm <name>] [options]     (or: skillsym library)

Your libraries, the folders you linked with add --link. A library's name is its folder's name; two with the same name
need the full path.

  lib              List them: skills, whether they are there, and whether they are in git
  lib open <name>  Print the folder and open it in your editor or file manager
  lib unlink <name>  Stop using the library but keep its skills: each becomes a real copy in the hub, and agents keep
                   working. If the library is gone or not connected, its snapshot is used
  lib rm <name>    Remove its skills from the hub and every agent, asking first. To keep them, use lib unlink

Neither changes your library's files.

Options:
  -dr, --dry-run     Show what unlink or rm would change; change nothing
  -y, --yes          Do not ask first

Examples:
  skillsym lib
  skillsym lib open my-skills
  skillsym lib unlink my-skills --dry-run
  skillsym lib rm my-skills`,

  completion: `Usage: skillsym completion <powershell|bash|zsh>

Print the script that turns on Tab: commands, skill names, agents and statuses, chosen to fit what you are typing.
Works with skillsym and ssym after a global install (npm install -g skillsym), not with npx.

Examples:
  skillsym completion powershell | Add-Content $PROFILE
  skillsym completion bash >> ~/.bashrc
  skillsym completion zsh >> ~/.zshrc

Open a new terminal afterwards. Your shell files are only changed by the command you run. In PowerShell, create $PROFILE first if
you have none, and your execution policy must allow it to run.`,

  config: `Usage: skillsym config [add <id> <folder> | remove <id> | open]

Without arguments, show the config file's location and every agent with its skills folder.

  config add <id> <folder>  Add an agent. A folder may start with ~; a relative one is taken from where you are
  config remove <id>        Take an agent out; refused while skills are assigned to it. Its files are not touched
  config open               Open the config file in $VISUAL or $EDITOR, else your default app (created if missing).
                            Without a terminal, or with --json, it only prints the path

To change a folder, or to set other fields such as alsoReads, edit the config file.

"newSkills": { "agents": ["claude", "codex"] } sets which agents sync links a skill newly found in the hub to
("*" = every installed agent). Without it, sync asks; the question can save its answer here.

Examples:
  skillsym config
  skillsym config add windsurf ~/.windsurf/skills
  skillsym config remove windsurf
  skillsym config open`,

  watch: `Usage: skillsym watch [options]

Keep running and watch the hub's skills folder, each installed agent's skills folder and the skills-json files.
About 2 seconds after changes stop, it syncs: a skill folder you create in the hub is registered and linked, a link
that was deleted or points nowhere is put back. One sync also runs at start and then every --interval seconds.
It never asks. Lines it prints:
  fixed      <skill> -> <agent>: what it repaired
  needs you  <skill> -> <agent>: what only you can decide (a hub folder deleted, a link replaced by other content);
             said once while the problem lasts
  resolved   <skill> -> <agent>: the problem is gone
New skills go to the agents in -a, or in config.json's newSkills.agents; with neither, watch says so once and leaves
them alone. If another skillsym command holds the hub, it tries again shortly.
Without a terminal it also appends every line, with an ISO timestamp, to <hub>/watch.log (renamed to watch.log.1 past
1 MB), and it keeps <hub>/watch.json up to date; "skillsym status" reads that file and starts with a "watch:" line.
Press Ctrl+C to stop. To start it at login, see the README.

Options:
  -a, --agent <ids>  Link new skills to these agents (and only sync these); '*' = every installed agent
                     ids: claude, codex, cursor, gemini, antigravity (agy), universal
  --report-only      Change nothing: report what watch would repair as "needs you" lines
  --interval <sec>   Full check every <sec> seconds (default 600; 0 = only when something changes)
  --log <file>       Append lines to this file (any mode); '-' = no log. Default: <hub>/watch.log without a terminal

watch takes no --dry-run, --json or -y.

Examples:
  skillsym watch
  skillsym watch -a claude,codex
  skillsym watch --report-only --interval 60`,

  migrate: `Usage: skillsym migrate [options]

Migrate legacy Antigravity setup (custom "gemini" config, old junctions, and broad whole-folder entries in skills.json)
to built-in "antigravity" skills-json delivery. Backs up every edited file first and leaves custom entries and real
folders untouched.

Options:
  -dr, --dry-run     Show what migrate would change; change nothing
  -y, --yes          Do not ask first

Examples:
  skillsym migrate --dry-run
  skillsym migrate`,
};

const ALIASES: Record<string, string> = { ls: "list", rm: "remove", library: "lib" };

/** Help for one command, or undefined if there is no such command. */
export function commandHelp(command: string): string | undefined {
  const text = COMMAND_HELP[ALIASES[command] ?? command];
  return text && `${text}\n\nAlso: --json for machine-readable output, -h for this help.`;
}
