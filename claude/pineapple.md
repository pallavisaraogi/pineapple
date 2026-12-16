---
description: Pineapple, the PR bot: awake | sleep | status | <repo> <n> (review now) | merge <repo> <n> | setup | login | alerts | fix-vulns | engine | model | effort | org | repos | repo-ignore | folders | feature | or any request in plain English
argument-hint: <repo> <n> | merge <repo> <n> | awake | sleep | status | logs [n] | setup | login [claude|codex] | alerts [repos …] | fix-vulns [repo] | engine [claude|codex [model [effort]]] | model [name] | effort [level] | frequency [prs|alerts <dur>] | org|repos|repo-ignore|folders [add|remove|set] … | feature [approve|address|own on|off] | <plain English>
allowed-tools: Bash(pineapple:*)
---
Run `pineapple $ARGUMENTS` (use `status` if no argument was given) and reply with its output: one line for awake/sleep/engine/model/effort and settings changes, the full list for `status`, `alerts`, `feature` and `setup`. For `logs`, summarise what happened (reviews done, errors) in a few lines and link the log file.

If the argument is just `engine`, `model` or `effort` (no value), don't stop at the output: ask with AskUserQuestion. Its "choose:" line lists the choices. Put the current one first, marked "(current)". Offer at most 4 options; for longer lists pick the most useful ones and name the rest in the question, since "Other" lets the user type any of them. Then run `pineapple <engine|model|effort> <choice>` and reply with its line. For `engine`, after a switch also offer the new engine's model choices the same way.

`setup` can't ask its questions here (no terminal): show what it printed, then offer to change settings with the commands it lists.

`login`: run `pineapple login` (no arguments) to show how each AI logs in. Never ask for, accept or pass an API key in this chat, because it would be stored in the conversation. To switch to an API key, tell the user to run `pineapple login claude` (or `codex`) in their own terminal. Switching back to the personal account is fine here: `pineapple login <claude|codex> personal`.
