# AGENTS.md

## Commands

- Check everything: `./scripts/verify.sh`. CI runs the same script.

## Gotchas

## Decisions not in the repo

- Open PRs ready, not as drafts, and enable auto-merge (`gh pr merge --auto --squash`).
- Never weaken, skip or delete a test to make CI pass. If a test blocks you, stop and report it.
- If `main` is red, fix it first.
- Merge the base into a head branch instead of rebasing, except when restacking a child after its parent merges.
- No code comments.
- Everything committed is in English.
- Agent commits end with an AI co-author trailer.
- A review finding names file:line and a concrete failure scenario. Without a scenario, leave it out.
- Formal verification stays declined unless Jhonny asks for it.
- Write code, comments, and documentation in English.
- Apply UI wording changes to English, Spanish, and Hebrew together, unless the user limits the change to specific languages.
- Keep the neumorphic, contemplative layout.
- Do not modify licensed content, remove required attributions, or commit private datasets.
- Public code may ship with mock data. Licensed texts stay off the public branch.
- Preserve current reading behavior when refactoring.
- Do not run `eas update`, `eas build` or `eas submit` for a pull request.
