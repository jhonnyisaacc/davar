---
name: verify
description: Drive the real Davar app to prove a change works the way a reader sees it. The web reader runs on a Bun dev server plus headless Chromium over CDP; the Hono API, the Python knowledge worker, the Python pipelines, and the Expo packager have sibling control CLIs in scripts/control/. Use after any user-visible change under web/ or shared/, after changes to api/, scripts/knowledge, or the dict and Delitzsch pipelines, for bug reproduction, and whenever a playbook asks for the driver skill.
---

# Verify Davar

The primary surface is the web reader in `web/`. Drive it with the repo's own harness, `scripts/control/web.ts`. It starts the dev server and a headless Chromium on a debug port, then opens routes, clicks controls, and captures evidence. Every command prints `key value` lines and starts with `status ok` or `status fail` plus a `reason`, so act on the `reason` instead of guessing.

Run every command from the repository root.

## Launch

```bash
bun scripts/control/web.ts start
```

- The harness runs `google-chrome`. When that is not on `PATH`, set `CHROME_PATH` to the executable of any Chromium build (Chrome, Chromium, Brave, Edge) for every command.
- `start` runs `bun run dev` in `web/` (gateway on `5173`, hot HTML on `5174`) and then the browser with CDP on `9222`. The browser opens at a phone-sized 390x844 window.
- It is ready when it prints `status ok` with `url http://127.0.0.1:5173`. It waits on its own; don't poll. The first run can take minutes while `ensure-static-data` builds `/data`. Give the command a 10-minute timeout.
- If `web/.env` is missing, `start` copies `web/.env.example` and records that, so `reset` can remove it later.
- `start` refuses with `already-running`, `port-busy`, `html-port-busy`, or `cdp-busy`. Never stop someone else's process to free a port. Run `doctor`. If the instance is yours, reuse it. If it isn't, use an isolated instance (see below).

**Isolated second instance.** Run state lives in `$DAVAR_VERIFY_ROOT/web` (default `/tmp/davar-verify/web`). To run beside another instance, give every command the same environment:

```bash
export DAVAR_VERIFY_ROOT=/tmp/davar-verify-b DAVAR_WEB_PORT=5273 DAVAR_WEB_CDP_PORT=9322
```

`DAVAR_WEB_PORT + 1` is the hot HTML port, so leave it free.

## Doctor

```bash
bun scripts/control/web.ts doctor
```

This is read-only. It checks that the recorded server and browser processes are alive, that they own the app and CDP ports, and that CDP answers. Run it first whenever anything looks off. `not-running` means start a new instance. `port-not-ours` or `cdp-not-ours` means another process holds the port, so don't drive it.

## Drive

```bash
bun scripts/control/web.ts drive open /verse/Genesis/1/1
bun scripts/control/web.ts drive click Next verse
bun scripts/control/web.ts state
```

- `drive open <path>` navigates to a same-origin path and waits up to 45 s for the URL to match and the body to have text. It prints the URL and the first 500 characters of page text.
- `drive click <name>` clicks the first `button`, `a`, or `[role=button]` whose `aria-label`, or else whitespace-collapsed text, equals `<name>` exactly. Then it waits 800 ms and prints the URL and text. The name is case-sensitive and must match the whole label.
- `drive select <label> <option>` picks the option whose visible text equals `<option>` in the `<select>` whose `aria-label` equals `<label>`. Quote a label with spaces. The label and option follow the UI language, so after a switch to Spanish the language control is `Idioma` and English is `Inglés`.
- `state` prints the current URL, title, and text without acting.
- `drive type <label> <text>` sets the value of the `input` or `textarea` whose `aria-label` equals `<label>`, the way React sees typing. Quote a label with spaces.
- `drive wait <text>` waits until the page text contains `<text>` and prints the wait in `ms`. It gives up after 120 s, or `DAVAR_WEB_WAIT_MS`.
- The harness has no scrolling, key-press, or viewport actions. A feature that needs them is out of reach until someone adds the action to `scripts/control/web.ts`. Report that instead of claiming the feature passed.

Routes come from `shared/destinations.ts`: `/verse/<Book>/<chapter>/<verse>`, `/home`, `/widgets` (calendar), `/assemblies`, `/commentary`, `/settings`, `/account`, `/sources`, `/commentary-sources`, `/support`, `/donate`, `/features`, `/terms`, `/privacy`, `/feedback`. Feature recipes are in [features/](features/README.md).

## Evidence

```bash
bun scripts/control/web.ts evidence
```

This writes a full-page `screenshot.png`, `state.txt` (URL, title, full text), and a transcript, if one exists, to `artifacts/verify/web/<timestamp>-<last action>/` and prints that `path`. `artifacts/verify/` is git-ignored. Run `evidence` right after the action you are proving, because the folder is named after the last `open` or `click`.

Proof standards:

- Exercise the real reader path through routes and visible controls. Don't call internal setters, and don't seed `localStorage` by hand.
- Capture before and after: one `evidence` before the action and one after, so the change of state is visible.
- Read the screenshot, not just the text. Hebrew niqqud, RTL direction, and layout regressions only show in the image.
- Commentary, accounts, assemblies, and the calendar API need `api/` running on port 3000 (`bun scripts/control/api.ts`). Without it those screens show their offline or error state. Say which state you proved.

## Cleanup

```bash
bun scripts/control/web.ts stop    # kills only the recorded server and browser trees
bun scripts/control/web.ts reset   # stop, delete the run dir, delete web/.env only if start created it
```

Both commands kill by recorded PID, never by process name. Neither one touches `artifacts/verify/`, so evidence survives cleanup. Run `stop` after every failed attempt too, so a broken run doesn't leave ports held.

## Other surfaces

Each sibling CLI accepts the same subcommands as `web.ts` (`doctor`, `start`, `stop`, `drive`, `state`, `evidence`, `reset`), prints the same `status` and `reason` lines, and keeps run state under `$DAVAR_VERIFY_ROOT/<app>`. Evidence goes to `artifacts/verify/<app>/`.

- **Hono API.** `DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/davar_server_test bun scripts/control/api.ts start` serves port 3000 (`DAVAR_SERVER_PORT` overrides it) and fails with `database-url-missing` without the variable. `doctor` requires `GET /up` to return `{"status":"ok"}`. `drive get <path>` is the only action, HTTP GET. `evidence` saves the status and body.
- **Knowledge worker.** `bun scripts/control/worker.ts start` opens the tmux session `davar-verify-worker` and needs `python3` with `jsonschema` and `referencing`. `drive validate` checks the committed pilot and `drive check` rebuilds it in a temp directory and compares. Neither writes product data. `evidence` saves the output and exit code.
- **Python pipelines.** `bun scripts/control/python.ts start` records the interpreter (`DAVAR_PYTHON` overrides it). `doctor` compares it with the `mise.toml` pin and reports `gap yes` without failing. `drive help` prints the dict CLI help and `drive fixture` runs the pinned Delitzsch dry run.
- **Expo packager.** `bun scripts/control/mobile.ts start` starts Metro on 8081 when `mobile/node_modules/expo` is installed. `state` reports the version and bundle id. `drive` and `evidence` exit `maestro-unimplemented`, so say the mobile UI was not driven instead of substituting the web reader.

`reset` on any of them stops only the recorded process or session and keeps `artifacts/verify/`.

## Local check

`./scripts/check` runs the same web, mobile, api, and python commands as `.github/workflows/ci.yml`. The api section needs a local Postgres at `DATABASE_URL`.

Keep the recipes honest with `/maintain-verification-skill` as features change.
