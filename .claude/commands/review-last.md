---
description: Review the latest Tirion change and turn the findings into one Tirion follow-up prompt
argument-hint: "[optional: 'commit' to review HEAD instead of the uncommitted diff]"
---

Use the `reviewer` subagent on the uncommitted diff (or on `HEAD` if the argument is `commit`: $ARGUMENTS).

Then:

1. If the reviewer says READY TO COMMIT, say so in one line and stop.
2. Otherwise write `.tirion/<step>.fixK.md` (next free K) as one Tirion prompt: a numbered list of the
   problems, each with `file:line` and the fix as an instruction, plus "run npm test and make sure it passes".
3. Show the human the list in short form and the command to resume the Tirion session from `docs/PROGRESS.md`.
