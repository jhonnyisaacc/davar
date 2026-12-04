# AGENTS.md

## Commands

- Check everything: `./scripts/verify.sh`. CI runs the same script.

## Gotchas

## Decisions not in the repo

- When opening a PR, enable auto-merge (`gh pr merge --auto --squash`).
- Write code, comments, and documentation in English.
- Apply UI wording changes to English, Spanish, and Hebrew together, unless the user limits the change to specific languages.
- Keep the neumorphic, contemplative layout.
- Do not modify licensed content, remove required attributions, or commit private datasets.
- Public code may ship with mock data. Licensed texts stay off the public branch.
- Preserve current reading behavior when refactoring.
