# 🍍 Pineapple

Pineapple reviews your GitHub pull requests for you, using **Claude Code** or **Codex**.

Turn it on and it works quietly in the background: when a PR needs your review, Pineapple reads it and leaves comments on GitHub, the way a careful teammate would. It runs on Mac, Windows and Linux.

## What it does

- **Reviews PRs you're asked to review** and posts its comments on GitHub, each labeled **Bug**, **Improvement**, **Nit** or **Question** so it's clear what to fix first
- **Reviews again** when the author pushes new changes
- **Reviews your own PRs** once, before your teammates see them
- **Sends you a notification** when it's done (click it to open the PR)
- **Watches security alerts** (Dependabot), if you want it to

It can also approve PRs that look good and fix review comments on your own PRs. Both are **off** until you turn them on.

## Before you start

You need:

1. **Node.js 18 or newer**: [nodejs.org](https://nodejs.org)
2. **Git**
3. **GitHub CLI**, logged in: install it from [cli.github.com](https://cli.github.com), then run `gh auth login`
4. **Claude Code** or **Codex**, installed and logged in. One of them is enough.
   - Claude Code: `npm install -g @anthropic-ai/claude-code`, then `claude auth login`
   - Codex: `npm install -g @openai/codex`, then `codex login`

Not sure you have everything? Install Pineapple and run `pineapple setup`. It checks for you.

## Install

```sh
npm install -g github:pallavisaraogi/pineapple
```

## Start

```sh
pineapple awake
```

That's it. Pineapple is now watching your PRs. If Claude Code or Codex isn't logged in yet, Pineapple asks you to log in first.

- See what it's doing: `pineapple status`
- Stop it: `pineapple sleep`

## Setup (optional)

Pineapple works without any setup. To change how it behaves, run:

```sh
pineapple setup
```

It asks a few questions. **Press Enter to keep the default** for any of them.

| Setting | Default |
|---|---|
| AI | Claude Code (Sonnet, medium effort), or Codex if Claude Code isn't installed |
| Login | The account you're already logged in with in Claude Code or Codex |
| Which repos | Every repo you can see |
| Review your own PRs | On |
| Approve PRs that look good | Off |
| Fix comments on your own PRs | Off |
| Security alerts | Off |
| How often it checks | Every minute |

## Everyday commands

| Command | What it does |
|---|---|
| `pineapple awake` | Start watching |
| `pineapple sleep` | Stop |
| `pineapple status` | What it's doing right now |
| `pineapple logs` | What it did lately |
| `pineapple my-repo 42` | Review PR #42 in `my-repo` right now (or `owner/repo 42`, or paste the PR link) |
| `pineapple merge my-repo 42` | Merge it, but only if it's approved, checks are green, and there are no conflicts or open comments |
| `pineapple help` | Every command |

You can also ask in plain English, for example: `pineapple what's waiting for my review?`

## Choose what it watches

```sh
pineapple org add my-company            # only repos in this GitHub org
pineapple repos add web-app 'api-*'     # only these repos (* matches anything)
pineapple repo-ignore add old-project   # never touch this repo
```

Use `remove` instead of `add` to undo. Run a command on its own, like `pineapple repos`, to see the current list.

## Turn features on or off

```sh
pineapple feature                  # see what's on
pineapple feature approve on       # approve PRs when the review finds nothing wrong
pineapple feature address on       # fix review comments on your own PRs and push the fixes
pineapple feature own off          # stop reviewing your own PRs
```

Use `off` instead of `on` to turn any of them back off. Even with `approve` on, Pineapple only approves when the review found nothing, none of your comments are still open, and the PR hasn't changed since the review. It never approves your own PRs.

If you turn on `address`, also tell Pineapple where your code lives. It will then never touch a branch you're still working on:

```sh
pineapple folders add ~/code
```

## Pick the AI

```sh
pineapple engine    # Claude Code or Codex
pineapple model     # which model
pineapple effort    # how hard it thinks: lower is faster, higher is more thorough
```

Changes apply from the next review, with no restart needed. A paused review starts over on the AI you switched to.

## Use an API key instead of your account

By default, Pineapple uses the account you're already logged in with in Claude Code or Codex. To use an API key instead (yours or your organization's):

```sh
pineapple login claude    # or: pineapple login codex
```

Pick **API key** and paste it. It won't show on screen. Pineapple checks that the key works, then uses it only for its own reviews. Your personal login stays exactly as it is.

The key is kept in the `.pineapple` folder in your home folder, readable only by you, and is never part of the code. To go back, run the same command and pick **Personal account**. `pineapple login` on its own shows what each AI is using.

## Security alerts

```sh
pineapple alerts repos add my-repo   # watch this repo's Dependabot alerts
pineapple alerts                     # list the open alerts
pineapple fix-vulns my-repo          # open a PR that fixes what it safely can
```

You get a notification whenever a new critical or high alert appears.

## Good to know

- **It posts as you.** Comments and approvals come from your GitHub account, with no "written by AI" note.
- **It's careful.** It never force-pushes, never pushes to `main`, and only merges when you ask.
- **Public repos:** keep `address` off there, or ignore those repos, because anyone can leave a comment.
- **It doesn't start on its own.** After you restart your computer, run `pineapple awake` again. If your computer sleeps while Pineapple has nothing to do, Pineapple goes to sleep too.
- **Usage limits:** if Claude Code or Codex runs out of usage, Pineapple tells you once, waits for it to reset, then carries on where it left off. To keep going meanwhile, switch to the other AI: `pineapple engine claude` (or `codex`).
- **Try things safely:** add `--dry` to see what would happen without changing anything, for example `pineapple merge my-repo 42 --dry`.
- **Mac:** `brew install terminal-notifier` makes notifications clickable and gives them the pineapple icon. The next `pineapple awake` asks once if "Pineapple" may send notifications: click Allow.
- **Windows:** run `git config --global core.longpaths true` once.

## Something not working?

1. `pineapple status`: is it awake?
2. `pineapple logs`: what happened?
3. `pineapple login`: is each AI logged in?
4. `pineapple setup`: checks that everything is installed and logged in.

## Use it from Claude Code

Copy the `/pineapple` command into Claude Code once:

```sh
cp "$(npm root -g)/pineapple-pr-bot/claude/pineapple.md" ~/.claude/commands/
```

Then type `/pineapple status` (or any other command) inside Claude Code.

## Uninstall

```sh
pineapple sleep
npm uninstall -g pineapple-pr-bot
```

Pineapple keeps its settings and history in the `.pineapple` folder in your home folder. Delete that folder to remove everything.
