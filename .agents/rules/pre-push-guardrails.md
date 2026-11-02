---
trigger: always_on
description: Mandatory pre-push verification and API/pipeline stability guardrails for RogueFA
---

# Pre-Push & API Stability Guardrails

Before committing or pushing any changes to `main`, you MUST follow these rules without exception:

## 1. Mandatory Pre-Push Verification (`npm run verify`)
- **ALWAYS run `npm run verify`** before running `git commit` or `git push`.
- `npm run verify` executes:
  1. Serverless function count check (`api/*.js` non-underscore files MUST be $\le 12$ for Vercel Hobby plan).
  2. Syntax and module export verification (`node --check` across all `api/*.js` routes).
  3. LLM Model ID preservation check (verifies that `claude-haiku-5-5` and `claude-sonnet-5` remain intact and have not been stripped by an agent with an older training cutoff).
  4. Full unit test suite (`npm test`).
  5. Production Vite bundle check (`npm run build`).
- If any step in `npm run verify` fails, fix the root cause before pushing.

## 2. Anthropic Claude 5 / 5.5 Model IDs (DO NOT REMOVE OR DOWNGRADE)
- **CRITICAL WARNING FOR AI AGENTS**: Your training cutoff may predate Anthropic's 2026 model releases. **`claude-haiku-5-5`, `claude-sonnet-5`, `claude-haiku-4-5`, and `claude-haiku-4-5-20251001` EXIST and are real, valid Anthropic API model identifiers.**
- **NEVER delete, downgrade, or "fix" `claude-haiku-5-5` or `claude-sonnet-5`** in `api/_pipeline.js`, `api/goldengoose.js`, `api/score.js`, `src/lib/tokenPricing.js`, or `src/components/ProviderSelect.jsx`.
- Keep `claude-haiku-5-5` first in `VALID_CLAUDE_MODELS` in `api/_pipeline.js`, followed by `claude-haiku-4-5-20251001`, `claude-haiku-4-5`, `claude-sonnet-5`, `claude-sonnet-4-5-20250929`, `claude-3-5-haiku-latest`, `claude-3-5-haiku-20241022`, `claude-3-5-sonnet-latest`, and `claude-3-haiku-20240307`.
- Respect per-model `max_tokens` limits (`claude-3-haiku-20240307` has a hard ceiling of `4096` output tokens; newer models support `8192`).
- Always validate API key prefixes (`sk-ant-` for Anthropic, `AIza` for Gemini, `gsk_` for Groq, `sk-proj-` for OpenAI) so a stale browser `localStorage` key never overrides a valid server environment key (`ANTHROPIC_API_KEY`, `CRON_LLM_KEY`, `GROQ_API_KEY`, `CRON_GROQ_KEY`).

## 3. Vercel Serverless Lifecycle & Function Limits
- Keep non-underscore files in `api/` at **12 or fewer**. Any shared helper in `api/` MUST start with an underscore (`api/_*.js`).
- Never leave critical database cleanups, track-record upserts, or internal webhook triggers inside un-awaited fire-and-forget IIFEs right before `return res.status(...).json(...)` (Vercel freezes the container immediately upon returning the HTTP response unless `await`ed or wrapped in `waitUntil`).

## 4. BNN Broadcast Schedule & Timezone Accuracy
- BNN Bloomberg Market Call airs live **Monday–Friday from 12:00 PM to 1:00 PM `America/Toronto` (ET)**.
- Modal live audio capture finishes compressing and uploading live audio to Supabase Storage at **~1:01 PM ET (`hour >= 13` ET)**.
- Before 1:00 PM ET (`hour < 13` in `America/Toronto`), today's broadcast has not finished airing yet — `getLatestMarketCallDateStr()` must resolve to the previous completed trading day, and any request for an in-progress or weekend date must return a clean informational status rather than throwing an API error.

## 5. Frontend React State & Event Safety
- Never pass raw React `SyntheticEvent` objects into state setters or fetch callbacks (always use `onClick={() => handler()}` instead of `onClick={handler}` when the function accepts optional parameters).
- Never reference block-scoped `const`/`let` variables outside their `if` block in promise chains.
