# Commentary

The commentary screen answers a question from the Shaul articles and the video lessons, with numbered `[k]` citations. It is behind the `commentary` product flag and needs the API, a corpus in the database, and a free OpenRouter model.

## Sub-features

- `commentary-open` opens `/commentary` with the current verse as context.
- `commentary-consult` sends a consultation and shows the answer with its citations.

## How to get to it (user POV)

- Open `/commentary` directly.
- Use the Commentary tab.

## Preconditions

1. A database with the corpus. The command is idempotent:

   ```bash
   cd api && DATABASE_URL=<db> SHAUL_DIR=<shaul checkout> bun run setup:commentary
   ```

   It prints `"status": "activated"` with 732 articles and 1102 transcripts at Shaul revision `8c94b0fe`. A second run prints `"already_active"`.
2. The API, with the flags and the model forced for development. Export the OpenRouter key without printing it:

   ```bash
   export OPENROUTER_API_KEY=... OPENROUTER_MODEL=baidu/ernie-5.5-flash-preview:free
   export DAVAR_DEV_FLAGS=commentary,ai_shared_openrouter,account_sign_in
   DATABASE_URL=<db> bun scripts/control/api.ts start
   ```

   `GET /api/v1/capabilities` then shows `"commentary":true` and `"ai":{"available":true,"shared_openrouter":true}`.
3. The web harness: `bun scripts/control/web.ts start`.

## Driving it with scripts/control

- **Open.** `bun scripts/control/web.ts drive open /commentary`. Signed out, the text shows `What do you want to understand today?`, `Free AI through OpenRouter`, and `Start free consultation`.
- **Guest session.** `drive click Start free consultation`. The text shows `History`, `New conversation`, `Ask Davar`, `Send`.
- **Ask.** `drive click New conversation`, then `drive type "Ask Davar" "What is the Son of Man?"`, then `drive click Send`.
- **Wait for the answer.** `drive wait "[1]"` prints `ms` until the first citation appears. `DAVAR_WEB_WAIT_MS` changes the 120 s limit.
- **Proof.** `bun scripts/control/web.ts evidence`. `state.txt` holds the full page text and `screenshot.png` the full page. The card reads `user`, the question, `assistant`, the answer with `[k]` marks, then one link per citation, `[k] <title> — <sections>` for an article and `[k] <title> — <channel> · m:ss` for a video moment.
- **Language.** `drive open /settings`, then `drive select Language Español` (or `drive select Idioma Hebreo`, `drive select Idioma Inglés`). Only the reader chrome changes: the chat labels are English in every language.

## Mobile

`scripts/control/mobile.ts` cannot tap. Start Metro with the local API (`EXPO_PUBLIC_API_URL=http://127.0.0.1:3000 bun scripts/control/mobile.ts start`), open the dev client with `xcrun simctl openurl <udid> "exp+davar://expo-development-client/?url=http%3A%2F%2F127.0.0.1%3A8081"`, and tap by hand or with a CGEvent click. Metro runs with `CI=1`, so a source change needs `mobile.ts stop` and `start`.

## Gotchas

- With the flag off, `/commentary` shows the articles only. Without the API, it shows its offline state.
- Free OpenRouter models change. `openai/gpt-oss-120b:free` now returns 404 "unavailable for free". Check `https://openrouter.ai/api/v1/models` for `:free` ids.
- The free tier rate-limits bursts. A burst of questions returns `provider_unavailable` within a second, and the screen switches to `AI is unavailable right now. You can keep reading Shaul’s articles.` Space questions out.
- An answer with a missing citation fails as `invalid_grounded_response` and shows the same message.
- Each guest costs one of three `auth/guest` calls per address per window. Reopening `/commentary` drops the web guest session.
- The answer language follows the question, not the UI: an English question in the Hebrew UI gets an English answer.
