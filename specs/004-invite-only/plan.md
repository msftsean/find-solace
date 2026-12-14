# 004: Invite-only Solace agent

## Why

`/api/chat` was an anonymous proxy to APIM and Azure OpenAI. Anyone who found the site could
use the agent, and because the browser builds the request (system prompt, `max_tokens`,
everything), anyone could also POST arbitrary prompts straight at `/api/chat` and use it as a
free GPT-4.1-mini endpoint.

The "New signup on Solace!" emails with `Source: unknown` come from `/api/subscribe`, the
starter-kit newsletter form. Every form on the site sends `source` (footer, inline, popup) and a
`ts` timestamp, so `unknown` means the POST came straight at the API (a script), and the old time
check was skipped whenever `ts` was missing. Newsletter signups never gated the agent.

## What changed

| Piece | Change |
|---|---|
| `api/shared/access.js` | allowlist (app setting + `access` table), HMAC-signed tokens, cookies, rate limits, bot checks, attribution |
| `api/access` (POST) | request access. Allowlisted: email a 30 min magic link. Otherwise: waitlist row + owner email. Same response either way |
| `api/verify` (GET) | magic link to 30 day `HttpOnly; Secure; SameSite=Lax` cookie scoped to `/api`, redirect to `/?access=granted` |
| `api/session` (GET, DELETE) | access check and sign out |
| `api/chat` | requires session for a still-allowlisted email; per-user 30 req/10 min; per-user and global daily token budgets; only `messages` and `temperature` pass through, `max_tokens` capped at 800, injected system messages rejected; hashed user id sent to APIM as `X-Solace-User`; kill switch |
| `api/subscribe` | drops posts without `ts`/`source`; stores referrer, landing page and UTM tags; notification says whether the email has agent access |
| `access.js` | first-touch referrer/UTM capture; invite gate modal shown when chat returns 401; handles `?access=granted/expired` |
| `*.html` | load `access.js`; chat shows the gate on 401; newsletter forms send attribution |
| `privacy.html` | mentions access emails, referrer/UTM and the sign-in cookie |
| `infra/apim/solace-chat-policy.xml` | per-user and global `llm-token-limit` (needs a non-Consumption APIM tier) |
| `infra/budget.bicep` | monthly RG budget, alerts at 50/80/100% actual and 100% forecast |
| `api/tools/solace-admin.js` | allow, revoke, approve (`--invite`), waitlist, subscribers, usage, prune |

Second way in: SWA's built-in GitHub provider. `/api/chat` accepts the `x-ms-client-principal`
header (set by SWA, client values are dropped) when `identityProvider` is `github` and the login is
in `SOLACE_ALLOWED_GITHUB`. The gate shows a "Sign in with GitHub" link.

Revocation is immediate (within the 60 s allowlist cache): every chat call re-checks the allowlist.
Everything fails closed: no `SOLACE_SESSION_SECRET` or no table storage means no chat.

## App settings (SWA > Environment variables)

| Name | Value |
|---|---|
| `SOLACE_SESSION_SECRET` | **required.** `openssl rand -hex 32` |
| `SOLACE_ALLOWLIST` | seed emails, comma separated (the table can add or revoke more) |
| `SOLACE_ALLOWED_GITHUB` | GitHub logins allowed through SWA's built-in GitHub sign-in (`/.auth/login/github`) |
| `SITE_URL` | `https://www.findsolace.io` |
| `SOLACE_DAILY_TOKEN_LIMIT` | per user per UTC day, default `50000` |
| `SOLACE_GLOBAL_DAILY_TOKEN_LIMIT` | all users per UTC day, default `500000` |
| `SOLACE_MAX_OUTPUT_TOKENS` | default `800` |
| `SOLACE_AGENT_ENABLED` | set `false` to switch the agent off without a deploy |

Existing settings still used: `AZURE_STORAGE_CONNECTION_STRING`, `ACS_CONNECTION_STRING`,
`SENDER_EMAIL`, `NOTIFY_EMAIL`, `APIM_GATEWAY_URL`, `APIM_SUBSCRIPTION_KEY`.

## Rollout

1. Set `SOLACE_SESSION_SECRET`, `SOLACE_ALLOWLIST`, `SITE_URL` on the SWA (before merge, so the
   gate works the moment it deploys).
   ```bash
   az staticwebapp appsettings set -n <swa-name> -g solace-rg --setting-names \
     SOLACE_SESSION_SECRET=$(openssl rand -hex 32) \
     SOLACE_ALLOWLIST="you@example.com" \
     SITE_URL=https://www.findsolace.io
   ```
2. Merge. The SWA workflow deploys; the PR preview environment can be used to test first
   (preview gets the same app settings).
3. Budget:
   ```bash
   az deployment group create -g solace-rg -f infra/budget.bicep \
     -p amount=25 contactEmails='["you@example.com"]'
   ```
4. Hard ceiling on Azure OpenAI (works on any tier): lower the deployment's capacity, for
   example 30K to 10K TPM:
   ```bash
   az cognitiveservices account deployment create -g solace-rg -n solace-openai \
     --deployment-name gpt-41-mini --model-name gpt-4.1-mini --model-format OpenAI \
     --sku-name Standard --sku-capacity 10
   ```
5. APIM token limits: only if APIM moves off Consumption (Basic v2 or higher). Paste
   `infra/apim/solace-chat-policy.xml` as the `solace-chat` API policy. On Consumption,
   `llm-token-limit` and `rate-limit-by-key` aren't available, so the IP rate limit in the old
   policy (which keyed on the Function's outbound IP anyway) isn't doing per-visitor limiting.

## Admin

```bash
cd api && npm ci
export AZURE_STORAGE_CONNECTION_STRING='...'
node tools/solace-admin.js waitlist
node tools/solace-admin.js approve someone@example.com --invite   # needs ACS + secret env vars
node tools/solace-admin.js revoke someone@example.com
node tools/solace-admin.js subscribers --not-allowed
node tools/solace-admin.js remove-subscriber spam@outlook.com --yes
node tools/solace-admin.js usage
```

## Existing accounts

There are no user accounts: the agent never had a login, so the gate itself cuts off every
current anonymous user. The only stored people are newsletter rows in the `subscribers` table.
`subscribers --not-allowed` lists them; `remove-subscriber` deletes one (for example scripted
signups like the `Source: unknown` ones).

## Not in this change

- System prompt still lives in the page. Moving it server-side would stop invited users from
  rewriting it, and would shrink requests.
- Cloudflare Turnstile on the forms (the `ts`/`source` checks stop the direct-POST bots seen so far).
- Streaming: SWA managed Functions (v3) still buffer the SSE response.

## Tests

`cd api && npm test` (node:test, in-memory table fake, no Azure needed): 17 cases covering
tokens, the 401 gate, revocation, parameter stripping, quotas, kill switch, waitlist and
attribution, rate limits, magic link, sign out and fail-closed.
