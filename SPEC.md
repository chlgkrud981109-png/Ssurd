# Ssurd — Technical Specification

> AI cover letter analyzer for global job seekers — reads like a real recruiter, not a chatbot.
> Last updated: 2026-07 (recruiter-skim / interview-probes / live-coach release)

---

## Architecture Overview

```
Browser (vanilla HTML/JS, no framework/bundler)
    │
    ├── Firebase Auth (Google Sign-In + email/password, client SDK v10.12.0)
    ├── Firestore (client SDK reads/writes for user-owned data)
    │
    └── Cloudflare Pages
            ├── Static: index.html, write.html, dashboard.html, pricing.html, legal.html, style.css
            └── Functions (Workers runtime, WebCrypto only):
                    ├── functions/api/analyze.js        → POST /api/analyze
                    ├── functions/api/analyze-teaser.js → POST /api/analyze-teaser  (no auth)
                    ├── functions/api/company-news.js   → GET  /api/company-news    (no auth)
                    ├── functions/api/share.js          → POST /api/share
                    ├── functions/api/lemon-webhook.js  → POST /api/lemon-webhook
                    └── functions/share/[id].js         → GET  /share/{id}          (public page)
```

## Environment Variables (Cloudflare Pages dashboard / `.dev.vars` locally)

| Key | Used by | Description |
|-----|---------|-------------|
| `ANTHROPIC_API_KEY` | analyze, analyze-teaser | Claude API key |
| `FIREBASE_SERVICE_ACCOUNT` | share, analyze-teaser, lemon-webhook | Service account JSON (stringified) — server-side Firestore writes |
| `LEMON_WEBHOOK_SECRET` | lemon-webhook | HMAC signing secret |
| `TEASER_IP_SALT` | analyze-teaser | Optional IP-hash salt (has default) |

---

## Design System (July 2026 rebrand — Runway-inspired)

- **Dark-first**: dark tokens on `:root`, light overrides on `:root[data-theme="light"]`. User toggle (☀/☾) in every nav → `ssurdToggleTheme()`, persisted in `localStorage.ssurd_theme`, FOUC-free head snippet on every page.
- **Monochrome CTAs** via `--inv-bg/--inv-fg` (invert per theme). `#3182f6` (light) / `#6ba1ff` (dark) only for links/data points. Semantic score colors: green/yellow/red, dark-safe + light-darkened variants.
- 1px hairline borders, soft shadows, sentence-case labels, Inter primary; **DM Mono reserved for numerals/data**.
- Print (`@media print` at end of style.css) forces light tokens for PDF export.
- Fixed dark-palette artifacts (never read CSS vars): canvas share card (write.html `downloadCard`) and `functions/share/[id].js`.
- Landing hero has a **5.6s CSS/JS motion-graphic demo loop** (scan → score count-up → bars → chips → fix highlight); IntersectionObserver pauses offscreen; `prefers-reduced-motion` shows static end state.

---

## API Endpoints

### `POST /api/analyze` (auth: Firebase ID token)

Request:
```json
{
  "jobTitle": "Product Manager",
  "coverLetter": "...(100–3000 chars)",
  "jobDescription": "...(optional, capped 5000 chars)",
  "companies": [{ "name": "Google" }]
}
```

Claude `claude-sonnet-4-6`, `max_tokens: 5000`, JSON-only prompt (first `{...}` block extracted, `stop_reason === 'max_tokens'` → 500).

Report fields (**renderer must null-guard every section** — legacy saved reports lack newer fields):

| Field | Always? | Shape |
|---|---|---|
| `score`, `grade`, `summary` | ✓ | 0-100, S/A/B/C/D |
| `scores` | ✓ | {relevance, specificity, clarity, authenticity, impact} |
| `strengths` | ✓ | [{title, detail}] ×3 |
| `improvements` | ✓ | [{issue, why, before, after}] ×3 → Priority Fixes + **Apply Fix** buttons |
| `keywords` | ✓ | {matched[], missing[]} |
| `oneLineTip` | ✓ | "Senior recruiter's verdict" |
| `ats` | ✓ | {score, verdict pass/risky/fail, checks[6]: keywords/quantification/structure/length/cliches/contact} |
| `skim` | ✓ | {heat[] per sentence "hold"\|"skim"\|"lose", dropOff index or -1, verdict} — **sentence split rule `.!?`+whitespace must match client `/(?<=[.!?])\s+/`** |
| `interviewProbes` | ✓ | [{trigger, question, tip}] ×3-5 |
| `jdMatch` | JD only | {matchScore, requirements[≤8]: {requirement, status strong/partial/missing, evidence, suggestion}} |
| `companyInsights` | starter+ w/ companies | [{company, news[{title,url,source,summary}]}] |

**Plan gating (server-enforced):**

| Plan | Full reports/mo | Locked previews | Company Intelligence |
|------|----|----|----|
| free | 3 | +2 (runs 4-5: response stripped to `{score, grade, atsScore, atsVerdict, locked:true}`) | ✗ |
| starter | 10 | — | ✓ |
| admin | ∞ | — | ✓ |

Locked runs increment usage (bounds cost at 5 calls/user/mo), are **not auto-saved**, and details never leave the server.

### `POST /api/analyze-teaser` (no auth — visitor aha moment)

- Input: jobTitle (≤120), coverLetter (100–3000). JD/companies ignored.
- Trimmed report: score, grade, summary, scores{5}, **ONE** improvement, ats{score, verdict}. `max_tokens: 1200`.
- **Rate limit (fail-closed)**: Firestore atomic `fieldTransforms` increment-first on `teaser_limits/{sha256(salt|ip|day)[:24]}` + `teaser_limits/_global_{day}` → IP count>1 → 429, global>300 → 503. Limiter outage → 503 (never a free Claude call). Raw IPs never stored.
- Cost ceiling ≈ $6.60/day.

### `GET /api/company-news?companies=A,B,C` (no auth)

Google News RSS per company (≤3, 5 items each). Known issue: Google may bot-block Workers IPs (HTML instead of XML) — `_debug` field returned when parsing yields 0 items.

### `POST /api/share` (auth)

- Body `{analysisId}`. Idempotent (reuses `analyses.shareId`).
- Reads analysis with **user token**, writes sanitized `shares/{shareId}` with **service-account token**, patches `shareId` back.
- shareId = 11-char base62 via `crypto.getRandomValues`.
- Stored: flat scalars only (score, grade, 5 dims, atsScore/atsVerdict, jdMatchScore, jobTitle, delta, version, createdAt, uid). **Never**: letter/JD/feedback text.

### `GET /share/{id}` (public)

Server-rendered static-dark score card. OG/Twitter meta with score in `og:title` (unfurls on X). Tokenless Firestore read (public-read rule), `Cache-Control: max-age=3600`, 302 → `/` if missing. Share docs are immutable (X caches OG per-URL forever).

### `POST /api/lemon-webhook`

Verifies HMAC `X-Signature` → on `subscription_created/updated`: active/trialing → `plan:'starter'`, else `'free'`, written via service-account OAuth2 token (RS256 JWT, WebCrypto).

---

## Firestore

```
users/{uid}: email, plan (free|starter|admin), monthlyUsage, monthlyUsageMonth ("2026-07")

analyses/{id}: uid, jobTitle, coverLetter, jdText|null, report, createdAt,
               parentId|null, rootId (v1's own id), version (1,2,3…),
               previous {analysisId, score, scores, atsScore}|null, shareId|null
  → AUTO-SAVED client-side after every successful full run (pre-generated doc ref + setDoc).
  → Dashboard groups revision chains purely by rootId (never walk parentId — mid-chain deletes orphan it).

shares/{shareId}: sanitized flat scalars (see /api/share)

teaser_limits/{ipHash | _global_YYYY-MM-DD}: count (server-only, atomic increments)
```

**Security rules (Firebase console, NOT in repo):**
```
match /analyses/{id} {
  allow create: if request.auth != null && request.resource.data.uid == request.auth.uid;
  allow read, update, delete: if request.auth != null && resource.data.uid == request.auth.uid;
}
match /shares/{id} { allow read: if true; allow write: if false; }
// teaser_limits: no client match block = default deny (service account bypasses rules)
```

**Two auth paths**: analyze.js + share.js analysis-doc ops use the *user's ID token* (rules apply); lemon-webhook + shares/teaser_limits writes use the *service-account token* (bypasses rules).

---

## write.html — the app

**Input view** (`#viewInput`, form + sticky side panel ≥960px):
1. `1. Target role` — free text + searchable dropdown (ROLES: 7 categories, 80+ roles)
2. Companies (max 3, CO_GROUPS: 9 categories, 80+; starter-gated) + collapsed news toggle
3. `2. Job posting · optional` — collapsed JD block (≤5000 chars, "JD attached" chip)
4. `3. Your letter` — textarea (100–3000), Ctrl/Cmd+Enter submits

**Side panel**: **Live coach** (client-only heuristics, 300ms debounce, zero API cost — length 250-400 sweet spot, quantified-results counter, 24-phrase cliché detector with flags, JD keyword coverage % when JD ≥80 chars; works in teaser mode too) + "What you'll get" preview cards.

**Teaser mode** (logged out): form usable, analyze → `/api/analyze-teaser`, real score+bars+ONE fix rendered, rest locked, letter survives signup via `sessionStorage.ssurd_teaser` (1h TTL, never auto-run; prefilled after login with welcome banner). JD/company clicks show signup hints. Limit hit → button morphs to signup CTA (`index.html?signup=1` opens the signup tab).

**Result view** order: slim hero (title, vN badge, Improve & Re-analyze / Share / saved-state) → score block (count-up animation, grade pop, delta chip `▲ +12 vs v1`, verdict chips ATS/JD) → **skim heatmap** (sentence heat + drop-off marker) → **Priority Fixes** (full-width Before/After + ⚡Apply Fix) → ATS panel → JD match → **interview probes** → strengths/keywords → recruiter's verdict → Company Intelligence → footer (PDF = `window.print()`).

**Apply Fix**: matches raw `cImps[i].before` against `cLetter` (exact → whitespace-tolerant regex fallback → disabled "Not found"), patches letter+textarea, sticky bottom bar "N fixes applied — Re-analyze →" feeds `improveReanalyze()` (revision lineage → deltas next run).

**History load** (`?id=`): renders saved report (no animations), arms revision state so "improve an old letter" works.

**Share modal**: link copy + Post to X intent + canvas 1200×630 dark brand card download.

## dashboard.html

Usage card, 4 stats (Total / Average / Best / **Best improvement**), SVG score-trend chart (colors via `style=""` — **SVG attributes can't hold `var()`**), history grouped by rootId with vN badge + net delta + expandable chain, per-doc delete.

---

## Payments (Lemon Squeezy)

| | |
|---|---|
| Product / Variant / Checkout | 1152533 / 1803451 / UUID `564ac14e-d752-41eb-a45c-f7f187b37dc4` (**not interchangeable — URL uses the UUID**) |
| Checkout URL params | `?checkout[custom][uid]={uid}&checkout[email]={email}` → webhook reads `meta.custom_data.uid` |
| Price | $9/mo subscription (Merchant of Record) |
| Upgrade paths in-app | pricing.html (lemon.js overlay) + locked-report upgrade card (plain navigation, no lemon.js on write.html) |

Free = full product minus volume/CI (deliberate acquisition decision: ATS, JD match, skim, interview probes, revision tracking, share links all free). Starter = 10/mo + Company Intelligence.

---

## GA4 Funnel Events

`cta_click` → `teaser_start/complete{score}/signup_click{placement}/limit_hit` → `analysis_start`, `jd_attached`, `analysis_complete{score,grade,score_delta}` → `apply_fix{found}`, `applied_reanalyze`, `reanalyze_start{version}` → `locked_report_view{score}`, `locked_upgrade_click`, `checkout_start` → `share_link_created`, `share_card_download`, `share_page_view`, `share_cta_click`.

---

## Dev / Deploy

```bash
# Local (http://localhost:8788) — .dev.vars for env; quote the path (spaces + Korean)
npx wrangler pages dev . --port 8788

# Deploy
npx wrangler pages deploy . --project-name ssurd
```

Google Sign-In on localhost needs `localhost` in Firebase → Auth → Authorized domains.

## Invariants (do not break)

- Firebase config objects in HTML: untouched.
- Model `claude-sonnet-4-6`; prompts JSON-only; schema changes = `buildPrompt()` **and** write.html renderer **and** null-guard.
- Skim sentence-split rule shared verbatim between prompt and client.
- No company logos (copyright). No hardcoded hex in page markup/JS — `var()` tokens only (exceptions: canvas card, share/[id].js).
- Share docs immutable; locked runs never saved; teaser limiter fail-closed.
