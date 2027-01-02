# RankPulse

RankPulse is a Next.js and Supabase application for website SEO audits, audit reports, and tools for Google Business Profiles the user manages.

The repository contains website audit and reporting, account recovery and billing settings, Google Business Profile audit, performance, review and post tools, and a paid-gated Gemini/Groq/template fallback. Local compilation and synthetic tests do not establish live Google, AI, email, or authenticated deployment success. Stripe checkout is test-only; subscription availability and the introductory free-audit offer are not yet live. Local rank and competitor analysis foundations exist on main, but are not a verified live feature.

## Requirements

- Node.js 22 or newer, npm, and Git.
- A Supabase development project (or local Supabase via its CLI and Docker).
- Playwright Chromium for website audits.
- Optional Google and Sentry configuration with credentials from your own development projects.

## Local setup

1. Clone the repository and enter its directory.
2. Install exactly the locked dependencies and create your local environment file:

   ```sh
   npm ci
   cp .env.example .env.local
   ```

3. With a separate Supabase **development** project, set these in `.env.local`:
   - `NEXT_PUBLIC_SUPABASE_URL`: project URL.
   - `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY`: project publishable key.
   - `SUPABASE_SERVICE_ROLE_KEY`: server-side service-role key, never a public environment variable.
   - `NEXT_PUBLIC_SITE_URL=http://localhost:3000`: application origin.
4. Apply the checked-in migration files in `supabase/migrations/` in filename order to the development database. With a configured Supabase CLI and an empty development project, link it and use `supabase db push`. Review all pending migrations and take a backup before applying changes to an existing production database. Do not run a database reset on production. Confirm row-level security (RLS) and the installed migration version before testing audits.
5. In Supabase Authentication, set the Site URL and allow the exact application callback `http://localhost:3000/auth/callback`. Configure the Google sign-in provider if desired; Google's OAuth client should use the Supabase provider callback URI, not the RankPulse application callback. For external email confirmations and password reset, configure the project's SMTP service. Add the exact recovery callback `http://localhost:3000/auth/recovery` (and exact HTTPS production origin in that project) to the redirect allow-list.
6. Start the application:

   ```sh
   npm run dev
   ```

   Visit `http://localhost:3000`, create a development account, sign in, and open the dashboard.

## Website crawler

The crawler is disabled by default. Install Chromium:

```sh
npx playwright install --with-deps --only-shell chromium
```

On a trusted development deployment with the migrations applied, set `CRAWLER_ENABLED=true` and restart the server. Sign in, open the dashboard, and run an audit of a public website you are authorized to test. Confirm the audit status updates, SEO score and issue evidence appear, and the PDF downloads. The crawler limits each scan to ten pages, validates public hostnames and IPs, and blocks unsafe requests. JavaScript app shells may be rendered offline with bounded same-origin, pinned public requests; incomplete render results are labeled partial and excluded from SEO/AEO/GEO scores. These controls must remain enabled in development and production. A new migration permits one running audit per workspace and two across the server by default, atomically reserved; the short DB lock only protects reservation/finalization, not crawling. Adjust `audit_capacity.max_concurrent` with a privileged database operation only after measuring server memory and CPU, within the enforced 1–32 range. Five-minute cooldown and daily abuse caps remain. SEO scores shown on the dashboard come from saved results.

## Optional providers

Keep optional integrations disabled until you have reviewed their configuration and verified them in a separate test environment.

| Integration | Configuration |
| --- | --- |
| AI suggestions | `GEMINI_ENABLED`, `GEMINI_API_KEY`, `GEMINI_MODEL`; backup `GROQ_ENABLED`, `GROQ_API_KEY`, `GROQ_MODEL` (fixed supported backup `openai/gpt-oss-20b`). Both are disabled by default and require a current verified active live subscription for any provider call. With no entitlement, both disabled, or both fail, website standard findings and deterministic fix/reply/post templates are used. Drafts share database-backed workspace, global and lease limits. |
| Google Business Profile | `GMB_ENABLED`, `GMB_CLIENT_ID`, `GMB_CLIENT_SECRET`, and `GMB_TOKEN_ENCRYPTION_KEY`. Use an approved Google Cloud project that has Business Profile API access. Register the application origin's exact `/api/gmb/oauth/callback` redirect URI in its OAuth client. Connect only a profile you own or manage. |
| Google performance | `GMB_PERFORMANCE_ENABLED` (off by default); requires the connected owner/manager account and Business Profile Performance API access for the selected location. Requests read aggregate daily calls, directions and website clicks; no paid Places API. |
| Google writes | `GMB_REPLY_PUBLISH_ENABLED`, `GMB_POST_SCHEDULE_ENABLED`, `GMB_POST_DELETE_ENABLED`, and `GMB_POST_REPUBLISH_ENABLED`. Keep off until live authorization checks and user-approved action flows are tested. |
| Stripe | `STRIPE_CHECKOUT_ENABLED` plus test-mode `STRIPE_SECRET_KEY`, recurring INR price IDs, webhook signing secret and service-role key. The webhook route is `/api/stripe/webhook`. Checkout must not use real payment credentials while test-only billing is in effect. |
| Sentry | Set the project's server-only `SENTRY_DSN` and optional public `NEXT_PUBLIC_SENTRY_DSN` when enabling error monitoring. Explicit configuration is required; user/request/extra/breadcrumb details are excluded, traces/replays and build telemetry/source-map upload are disabled. |

Generate a fresh 32-byte base64url Google token-encryption key for a new test environment:

```sh
node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"
```

Do not commit credentials. Changing an existing encryption key makes previously encrypted refresh tokens unreadable. Keep provider quotas, data-handling requirements and consent separate from account sign-in.

### Review links and profile completeness

Run the audit for a location managed by the connected Google account. The review-sharing card uses the Google-provided [`metadata.newReviewUri`](https://developers.google.com/my-business/reference/businessinformation/rest/v1/accounts.locations#Metadata) from the same authorized location response; it does not construct a review URL from an unrelated ID or make a Places API request. If Google does not return a recognized review URL, follow [Google's review link instructions](https://support.google.com/business/answer/16816815). The QR is generated locally as a downloadable SVG. The editable WhatsApp request opens a draft for the operator to send, without a preselected recipient or automatic sending. Ask actual customers for honest feedback without incentives or review gating.

The confirmed profile completeness score is the equally weighted share of applicable core fields confirmed in that audit: name, primary category, contact phone, website, address or service area, regular hours, special hours, description, and services. Inapplicable fields are excluded; owner-review and unassessed fields are shown separately, not asserted missing. Photos, videos, other unmeasured content and search rankings are not part of this checklist. The score is not a Google rating or visibility guarantee. Neither the review link nor these completeness results are saved to the database by this feature.

### Review alerts and business performance

On the connected location, open Reviews to establish a baseline; subsequent owner-initiated refreshes show new reviews returned by Google and allow generic reply drafts. This is an in-app alert on check, not a push notification or background polling service. Only a location-key hash and check timestamp persist; no review text or review IDs are retained by this feature. The cursor expires after 30 days and clears on disconnect. Reply publishing remains separately disabled unless explicitly configured and approved.

The performance card reads the selected authorized location's daily call clicks, direction requests and website clicks over a chosen range. Unavailable metrics stay unavailable rather than being fabricated; totals are aggregate interactions, not completed calls or visits. Live GBP testing and Google project access remain prerequisites.

### Password reset

1. Apply the password recovery migration to the development project as part of the ordered migrations.
2. Generate a dedicated 32-byte base64url `AUTH_RECOVERY_SECRET` with the command above; store it server-side along with the existing service-role key. Do not reuse or expose it.
3. Allow-list the exact app origin's `/auth/recovery` URL in Supabase. Configure SMTP and test external delivery with an authorized test account. The default PKCE link can be opened in the requesting browser. For cross-browser token-hash recovery, use the Supabase reset email template with a fixed site URL, `{{ .SiteURL }}/auth/recovery?token_hash={{ .TokenHash }}&type=recovery`.
4. In RankPulse login, use **Forgot password?**, then the new password form only after successful Supabase recovery verification. Responses are generic to prevent account enumeration. A signed, HTTP-only 15-minute session-bound cookie and atomic one-time database record enforce reset; a failed/consumed attempt requires a new email. On success the app attempts global sign-out.

No live email or provider requests were sent by the synthetic test suite.

## Tests and build

```sh
npm test
node scripts/crawler-js-test.mjs
npm run lint
npm run typecheck
npm run build
npm audit
```

Unit tests cover session refresh, billing/entitlement gating, score semantics, Groq/Gemini fallback with mocked responses, recovery-ticket tampering/expiry, review-link validation, QR generation, profile completeness, performance aggregation and review cursors. These tests use synthetic data and do not call live providers. The standard build produces a standalone Next.js server; `npm start` starts that build.

For a local authenticated smoke test, use a development account and verify sign-in and reload of `/dashboard`, `/settings`, and an owned `/report/<id>`. Verify a second account cannot access the first account's reports. Check `/pricing` for the subscription preview and disabled real payments. Exercise any optional integrations only with test credentials and specific permission.

## Docker

```sh
docker build \
  --build-arg NEXT_PUBLIC_SUPABASE_URL=https://your-project.supabase.co \
  --build-arg NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY=your-publishable-key \
  --build-arg NEXT_PUBLIC_SITE_URL=http://localhost:3000 \
  -t rankpulse:local .
docker run --rm -p 3000:3000 --env-file .env.local rankpulse:local
```

Only public variables are build arguments. Pass server secrets at runtime and use a non-production environment file. The Dockerfile includes Chromium and runs as an unprivileged user; do not weaken sandboxing to work around browser startup errors. Configure actual deployment origin and public variables before building a production image. Keep live Google writes and payment flags off by default.

### Docker crawler smoke test (without live account credentials)

```sh
docker build --target smoke -t rankpulse-audit-smoke .
docker run --rm --init --ipc=host rankpulse-audit-smoke
```

The smoke stage first runs a sandboxed synthetic JavaScript hydration and request-security fixture, then scans a public example page and asserts a bounded SEO score. It retains the production Chromium sandbox and unprivileged user. GitHub Actions has a matching workflow. Successful local compilation is not a successful Chromium run: run this command on a Docker host with browser download/network access before deployment.

### Business creation and verification (disabled by default)

Set `GMB_ONBOARDING_ENABLED=false` until the Google Business Information and My Business Verifications APIs are approved and enabled for the exact OAuth project, the onboarding limits migration has been applied on a **nonproduction** database, and an authorized owner has passed the end-to-end pilot. Basic Google sign-in does not grant GBP access.

With `GMB_ENABLED=true` and `GMB_ONBOARDING_ENABLED=true`, a connected owner can select an owner-managed account, look up Google categories, enter an eligible storefront's real information, search for possible existing listings, and run Google's validation-only creation request. Creation requires a separate confirmation; the server repeats duplicate search and validation, checks connection ownership, and uses a request ID. Any possible match blocks creation and sends the owner to Google's claim/ownership workflow. Service-area-only businesses and uncommon address formats use Google directly. Hours can be completed in the existing profile workflow after creation.

A connected owner can then reload locations, select their business, explicitly request current verification status, and choose methods Google actually returns. The app supports eligible AUTO, SMS, phone, email and postcard methods; video and trusted-partner flows stay with Google. It does not offer a verification bypass or guaranteed approval. Google decides method eligibility and publication; verification history and Voice of Merchant are reported separately. The business owner enters a PIN only into the in-app verification form. PINs and Google response content are not saved to the database, logged, or sent to AI providers. The rate-limit table contains workspace/action counters only. In uncertain outcomes, refresh Google status rather than retrying automatically.

Mock regression: `node --test scripts/gmb-onboarding-test.mjs`. Test the migration on a disposable database, check service-role-only rate limiting, verify no duplicate creation on possible matches, use a real consenting business to check supported methods, and never create a fictitious listing or trigger a verification just to test. See [Google's verification guide](https://developers.google.com/my-business/content/manage-verification) and [location setup guide](https://developers.google.com/my-business/content/locations-setup).

Optional isolated SQL fixture: `PGLITE_MODULE=/absolute/path/to/pglite/dist/index.js node scripts/gmb-onboarding-db-test.mjs` (or install `@electric-sql/pglite` in a disposable test environment). This does not connect to Supabase.
