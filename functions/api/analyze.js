/**
 * Ssurd — Cloudflare Pages Functions
 * 파일 위치: functions/api/analyze.js
 * 자동으로 /api/analyze 엔드포인트가 됩니다.
 *
 * 배포 후 Cloudflare Pages 대시보드 → Settings → Environment Variables에서
 * ANTHROPIC_API_KEY 를 추가하세요. 코드에 키를 절대 넣지 마세요.
 */

const FIREBASE_PROJECT_ID = 'ssurd-6400c';
const FIRESTORE_BASE = `https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT_ID}/databases/(default)/documents`;

export async function onRequestPost({ request, env }) {
  const headers = {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
  };

  // Firebase ID 토큰 검증
  const authHeader = request.headers.get('Authorization');
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return new Response(JSON.stringify({ ok: false, error: 'Authentication required.' }), { status: 401, headers });
  }
  const idToken = authHeader.slice(7);
  let payload;
  try {
    payload = await verifyFirebaseToken(idToken, FIREBASE_PROJECT_ID);
  } catch {
    return new Response(JSON.stringify({ ok: false, error: 'Authentication failed.' }), { status: 401, headers });
  }
  const uid = payload.sub;
  const currentMonth = new Date().toISOString().slice(0, 7); // "2026-05"

  // Firestore REST API로 사용량 확인 (서버 사이드)
  const userDocUrl = `${FIRESTORE_BASE}/users/${uid}`;
  let used = 0, limit = 3, userDocExists = false, plan = 'free';
  try {
    const userRes = await fetch(userDocUrl, {
      headers: { 'Authorization': `Bearer ${idToken}` },
    });
    if (userRes.ok) {
      userDocExists = true;
      const userDoc = await userRes.json();
      const fields = userDoc.fields || {};
      plan = fields.plan?.stringValue || 'free';
      limit = plan === 'starter' ? 10 : 3;
      const storedMonth = fields.monthlyUsageMonth?.stringValue;
      used = storedMonth === currentMonth
        ? parseInt(fields.monthlyUsage?.integerValue || '0', 10)
        : 0;
    }
  } catch {
    // 사용량 확인 실패 시 통과 (fail-open)
  }

  // free: 3 full runs, then 2 "locked preview" runs (score only), then hard stop
  const FREE_LIMIT = 3, LOCKED_EXTRA = 2, STARTER_LIMIT = 10;
  let locked = false;
  if (plan !== 'admin') {
    if (plan === 'starter') {
      if (used >= STARTER_LIMIT) {
        return new Response(JSON.stringify({ ok: false, error: "You've used all 10 analyses this month. Your limit resets on the 1st." }), { status: 429, headers });
      }
    } else {
      if (used >= FREE_LIMIT + LOCKED_EXTRA) {
        return new Response(JSON.stringify({ ok: false, error: "You've used all your free analyses this month. Upgrade to Starter for 10/month, or wait for the reset on the 1st." }), { status: 429, headers });
      }
      if (used >= FREE_LIMIT) locked = true;
    }
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return new Response(JSON.stringify({ ok: false, error: 'Invalid request format.' }), { status: 400, headers });
  }

  const { jobTitle, coverLetter, companies = [], jobDescription = '' } = body;

  if (!jobTitle || jobTitle.trim().length < 2) {
    return new Response(JSON.stringify({ ok: false, error: 'Please enter the target role.' }), { status: 400, headers });
  }
  if (!coverLetter || coverLetter.trim().length < 100) {
    return new Response(JSON.stringify({ ok: false, error: 'Please enter at least 100 characters.' }), { status: 400, headers });
  }

  // Fetch company news if Starter/Admin plan and companies provided
  let companyNewsContext = [];
  if ((plan === 'starter' || plan === 'admin') && Array.isArray(companies) && companies.length > 0) {
    companyNewsContext = await fetchCompanyNews(companies.slice(0, 3));
  }

  const jdText = typeof jobDescription === 'string' ? jobDescription.trim().slice(0, 5000) : '';

  const prompt = buildPrompt(jobTitle.trim(), coverLetter.trim().slice(0, 3000), companyNewsContext, jdText);

  let claudeRes;
  try {
    claudeRes = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': env.ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: 'claude-sonnet-4-6',
        max_tokens: 6000,
        messages: [{ role: 'user', content: prompt }],
      }),
    });
  } catch {
    return new Response(JSON.stringify({ ok: false, error: 'Failed to connect to analysis service.' }), { status: 502, headers });
  }

  if (!claudeRes.ok) {
    const errBody = await claudeRes.text();
    console.error(`Claude API ${claudeRes.status}: ${errBody}`);
    return new Response(JSON.stringify({ ok: false, error: `Analysis server error (${claudeRes.status}). Please try again shortly.` }), { status: 502, headers });
  }

  const claudeData = await claudeRes.json();
  if (claudeData.stop_reason === 'max_tokens') {
    console.error('Claude response truncated (max_tokens)');
    return new Response(JSON.stringify({ ok: false, error: 'Report was cut off. Please try again.' }), { status: 500, headers });
  }
  const rawText = claudeData.content?.[0]?.text || '';

  let report;
  try {
    const match = rawText.match(/\{[\s\S]*\}/);
    if (!match) throw new Error('JSON not found');
    report = JSON.parse(match[0]);
  } catch {
    return new Response(JSON.stringify({ ok: false, error: 'Failed to parse analysis result. Please try again.' }), { status: 500, headers });
  }

  // Firestore 사용량 업데이트 (서버 사이드)
  try {
    if (userDocExists) {
      await fetch(
        userDocUrl + '?updateMask.fieldPaths=monthlyUsage&updateMask.fieldPaths=monthlyUsageMonth',
        {
          method: 'PATCH',
          headers: { 'Authorization': `Bearer ${idToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            fields: {
              monthlyUsage: { integerValue: String(used + 1) },
              monthlyUsageMonth: { stringValue: currentMonth },
            },
          }),
        }
      );
    } else {
      // 신규 사용자: 문서 생성
      await fetch(userDocUrl, {
        method: 'PATCH',
        headers: { 'Authorization': `Bearer ${idToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fields: {
            email: { stringValue: payload.email || '' },
            plan: { stringValue: 'free' },
            monthlyUsage: { integerValue: '1' },
            monthlyUsageMonth: { stringValue: currentMonth },
          },
        }),
      });
    }
  } catch (e) {
    console.error('Usage update failed:', e);
  }

  // Locked preview: details never leave the server — client blur is decoration, not enforcement
  if (locked) {
    return new Response(JSON.stringify({
      ok: true, locked: true,
      report: {
        score: report.score ?? 0,
        grade: report.grade || '-',
        atsScore: report.ats?.score ?? null,
        atsVerdict: report.ats?.verdict ?? null,
      },
    }), { headers });
  }

  return new Response(JSON.stringify({ ok: true, report }), { headers });
}

export async function onRequestOptions() {
  return new Response(null, {
    headers: {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    },
  });
}

// ── Firebase ID 토큰 검증 (WebCrypto) ──────────────────────────────────────

function b64urlDecode(str) {
  const b64 = str.replace(/-/g, '+').replace(/_/g, '/');
  return atob(b64 + '='.repeat((4 - b64.length % 4) % 4));
}

function b64urlToBuffer(str) {
  const bin = b64urlDecode(str);
  const buf = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
  return buf.buffer;
}

async function verifyFirebaseToken(token, projectId) {
  const parts = token.split('.');
  if (parts.length !== 3) throw new Error('Invalid token format');

  const header = JSON.parse(b64urlDecode(parts[0]));
  const payload = JSON.parse(b64urlDecode(parts[1]));

  const now = Math.floor(Date.now() / 1000);
  if (!payload.sub) throw new Error('Missing subject');
  if (payload.exp < now) throw new Error('Token expired');
  if (payload.aud !== projectId) throw new Error('Invalid audience');
  if (payload.iss !== `https://securetoken.google.com/${projectId}`) throw new Error('Invalid issuer');

  const jwksRes = await fetch('https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com');
  const { keys } = await jwksRes.json();
  const jwk = keys.find(k => k.kid === header.kid);
  if (!jwk) throw new Error('Signing key not found');

  const key = await crypto.subtle.importKey(
    'jwk', jwk,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false, ['verify']
  );

  const signingInput = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
  const sig = b64urlToBuffer(parts[2]);
  const valid = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, sig, signingInput);
  if (!valid) throw new Error('Invalid signature');

  return payload;
}

// ── 뉴스 수집 ──────────────────────────────────────────────────────────────

// Google News RSS first (richer, real headlines); if Google bot-blocks the Worker
// IP or times out, fall back to Hacker News so Starter's Company Intelligence
// doesn't come back empty. Only companies with at least one item are returned.
async function fetchCompanyNews(companies) {
  const results = await Promise.all(companies.map(async ({ name, domain }) => {
    const goog = await googleNews(name, domain).catch(() => []);
    const items = goog.length ? goog : await hackerNews(name, domain).catch(() => []);
    if (!items.length) return null;
    return { company: name, domain: domain || '', news: items };
  }));
  return results.filter(Boolean);
}

async function googleNews(name, domain) {
  const url = `https://news.google.com/rss/search?q=${encodeURIComponent(name)}+company&hl=en&gl=US&ceid=US:en`;
  const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(5000) });
  if (!res.ok) return [];
  const xml = await res.text();
  if (!xml.includes('<item>')) return [];
  const items = [];
  const itemRegex = /<item>([\s\S]*?)<\/item>/g;
  let match;
  while ((match = itemRegex.exec(xml)) !== null && items.length < 4) {
    const block = match[1];
    const title = (/<title><!\[CDATA\[(.*?)\]\]><\/title>/.exec(block)||/<title>(.*?)<\/title>/.exec(block)||[])[1]?.trim();
    const link = (/<link>(.*?)<\/link>/.exec(block)||[])[1]?.trim();
    const srcMatch = /<source url="(.*?)"/.exec(block);
    const srcDomain = srcMatch ? safeHost(srcMatch[1]) : (domain || 'news');
    if (title && link) items.push({ title: decodeEntities(title), url: link, source: srcDomain });
  }
  return items;
}

async function hackerNews(name, domain) {
  const res = await fetch(
    `https://hn.algolia.com/api/v1/search_by_date?query=${encodeURIComponent(name)}&tags=story&hitsPerPage=20`,
    { signal: AbortSignal.timeout(4000) }
  );
  if (!res.ok) return [];
  const data = await res.json();
  const nameRe = new RegExp(`\\b${String(name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i');
  return (data.hits || [])
    .filter(h => h.title && nameRe.test(h.title) && (h.points || 0) >= 10 && !/^(ask|show|tell) hn\b/i.test(h.title))
    .slice(0, 4)
    .map(h => ({
      title: h.title,
      url: h.url || `https://news.ycombinator.com/item?id=${h.objectID}`,
      source: h.url ? safeHost(h.url) : 'news.ycombinator.com',
    }));
}

function safeHost(u) {
  try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return ''; }
}

function decodeEntities(str) {
  return String(str)
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&');
}

// ── 프롬프트 ───────────────────────────────────────────────────────────────

function buildPrompt(jobTitle, coverLetter, companyNews = [], jdText = '') {
  return `You are a seasoned HR director with 20 years of talent acquisition experience at top-tier companies. You have reviewed over 10,000 cover letters and resumes. Analyze with a strict, honest lens — avoid vague generalities. Every piece of feedback must be directly actionable.

[Target Role]
${jobTitle}

[Cover Letter / Resume]
${coverLetter}
${jdText ? `
[Job Description — the actual posting this letter targets]
${jdText}

Because a job description is provided:
- Extract the 5-8 most important requirements from it (skills, experience, qualifications). Never more than 8.
- Judge each requirement against the letter: "strong" (explicit evidence in the letter), "partial" (implied or weak evidence), "missing" (not addressed).
- The Relevance score and keywords.matched/missing MUST be computed against THIS job description, not generic role expectations.
` : ''}
Recruiter skim simulation (always perform):
You are simulating your OWN real first-pass behavior: a 7-second skim before deciding to deep-read or move on.
- Split the letter into sentences (split wherever '.', '!' or '?' is followed by whitespace). Count them in order, 0-based.
- For each sentence, rate how it performs during the skim: "hold" (grabs and holds a skimming recruiter), "skim" (gets glossed over — neither helps nor hurts), "lose" (actively loses the reader: generic, cliché, or confusing).
- Identify dropOff: the 0-based index of the sentence where a skimming recruiter would most likely stop reading and move to the next application. Use -1 if the letter would hold attention to the end.

Interview probe prediction (always perform):
Predict what this letter will trigger in a real interview. Identify the 3-5 weakest or most probe-inviting claims and, for each, the exact question a senior interviewer would ask, and a one-line preparation tip.

ATS Compatibility evaluation (always perform):
Assess how this letter would survive automated Applicant Tracking System screening and a 6-second recruiter skim. Evaluate exactly these 6 checks:
- keywords: coverage of ${jdText ? "the job description's key terms" : `standard "${jobTitle}" keywords`} (exact terms matter to ATS parsers)
- quantification: presence of numbers, percentages, measurable outcomes
- structure: clear paragraphs, scannable, no walls of text
- length: appropriate length (roughly 250-400 words is ideal for a cover letter)
- cliches: density of buzzwords and filler ("passionate", "team player", "fast-paced environment", "synergy")
- contact: identifiable name, contact info, or explicit role reference
Each check gets status "pass", "warn", or "fail" plus one specific note citing the text.

Evaluation criteria:
1. Relevance (0-100): How directly does the applicant's background connect to this specific role's requirements?
2. Specificity (0-100): Are claims backed by concrete data, numbers, outcomes, and named projects — or just vague assertions?
3. Clarity (0-100): Is the writing active voice, well-structured, concise, and free of filler phrases?
4. Authenticity (0-100): Does it feel like a real person with genuine experience, or a generic template?
5. Impact (0-100): Are achievements framed in terms of measurable outcomes and business value?

Scoring calibration (be honest — grade inflation helps no one):
- 90-100: Exceptional. Would make a top recruiter immediately schedule an interview.
- 75-89: Strong. Clear value proposition with minor gaps.
- 55-74: Average. Some good elements but missing specificity or role alignment.
- 35-54: Weak. Generic claims, lacks evidence, needs significant rework.
- 0-34: Poor. Does not demonstrate fit for the role.

${companyNews.length > 0 ? `
[Target Companies — Recent News]
${companyNews.map(co => `
${co.company}:
${co.news.map((n, i) => `${i+1}. "${n.title}" (${n.source})`).join('\n')}
`).join('\n')}

For each company above, provide 1-sentence job-application insight per news item — how does this news affect what this candidate should emphasize? Be direct and specific.
` : ''}
Return ALSO tailoredOpening: the strongest opening paragraph this candidate could actually send for THIS role. It must be copy-ready as written — no "[Company]" placeholders, no advice, just the paragraph.

Return ONLY the JSON object below. Do not include any other text or explanation:

{
  "score": <overall score 0-100 integer>,
  "grade": <"S" | "A" | "B" | "C" | "D">,
  "summary": "<one-sentence honest assessment focusing on the single biggest factor, max 120 characters>",
  "tailoredOpening": "<a ready-to-paste replacement for the letter's opening paragraph — 2-3 sentences, first person, specific to this role and to the job description if one was given, no clichés, no placeholder brackets, max 320 characters>",
  "scores": {
    "relevance": <0-100>,
    "specificity": <0-100>,
    "clarity": <0-100>,
    "authenticity": <0-100>,
    "impact": <0-100>
  },
  "strengths": [
    { "title": "<strength title, max 40 characters>", "detail": "<cite specific evidence from the submitted text, max 140 characters>" },
    { "title": "<strength title, max 40 characters>", "detail": "<cite specific evidence from the submitted text, max 140 characters>" },
    { "title": "<strength title, max 40 characters>", "detail": "<cite specific evidence from the submitted text, max 140 characters>" }
  ],
  "improvements": [
    {
      "issue": "<issue title, max 40 characters>",
      "why": "<why this hurts the application from an HR perspective, max 120 characters>",
      "before": "<exact phrase or sentence copied from the submitted text>",
      "after": "<a concrete, specific rewrite of that phrase>"
    },
    {
      "issue": "<issue title, max 40 characters>",
      "why": "<why this hurts the application from an HR perspective, max 120 characters>",
      "before": "<exact phrase or sentence copied from the submitted text>",
      "after": "<a concrete, specific rewrite of that phrase>"
    },
    {
      "issue": "<issue title, max 40 characters>",
      "why": "<why this hurts the application from an HR perspective, max 120 characters>",
      "before": "<exact phrase or sentence copied from the submitted text>",
      "after": "<a concrete, specific rewrite of that phrase>"
    }
  ],
  "keywords": {
    "matched": ["<keyword or skill found in the text>", "<keyword>", "<keyword>", "<keyword>"],
    "missing": ["<important keyword for this role that is absent>", "<keyword>", "<keyword>", "<keyword>"]
  },
  "oneLineTip": "<the single highest-leverage change this applicant should make — be direct and specific, max 150 characters>",
  "ats": {
    "score": <ATS compatibility score 0-100 integer>,
    "verdict": <"pass" | "risky" | "fail">,
    "checks": [
      { "id": "keywords", "label": "Keyword coverage", "status": <"pass"|"warn"|"fail">, "note": "<specific note citing the text, max 110 characters>" },
      { "id": "quantification", "label": "Quantified impact", "status": <"pass"|"warn"|"fail">, "note": "<max 110 characters>" },
      { "id": "structure", "label": "Structure & scannability", "status": <"pass"|"warn"|"fail">, "note": "<max 110 characters>" },
      { "id": "length", "label": "Length", "status": <"pass"|"warn"|"fail">, "note": "<max 110 characters>" },
      { "id": "cliches", "label": "Clichés & buzzwords", "status": <"pass"|"warn"|"fail">, "note": "<max 110 characters>" },
      { "id": "contact", "label": "Contact & role reference", "status": <"pass"|"warn"|"fail">, "note": "<max 110 characters>" }
    ]
  },
  "skim": {
    "heat": [<one entry per sentence, in order: "hold" | "skim" | "lose">],
    "dropOff": <0-based sentence index where a skimming recruiter stops, or -1>,
    "verdict": "<one sentence: what the 7-second skim leaves the recruiter thinking, max 120 characters>"
  },
  "interviewProbes": [
    {
      "trigger": "<exact weak claim quoted from the letter, max 90 characters>",
      "question": "<the question a senior interviewer would ask about it, max 120 characters>",
      "tip": "<one-line preparation tip, max 110 characters>"
    }
  ]${jdText ? `,
  "jdMatch": {
    "matchScore": <0-100 integer — how well the letter covers the job description's requirements>,
    "requirements": [
      {
        "requirement": "<requirement from the JD, max 60 characters>",
        "status": <"strong" | "partial" | "missing">,
        "evidence": "<exact quote from the letter that addresses it, or empty string>",
        "suggestion": "<how to address it, max 110 characters; empty string if strong>"
      }
    ]
  }` : ''}${companyNews.length > 0 ? `,
  "companyInsights": [
    {
      "company": "<company name>",
      "domain": "<company domain e.g. google.com>",
      "news": [
        {
          "title": "<news headline>",
          "url": "<original article url>",
          "source": "<source domain e.g. reuters.com>",
          "summary": "<1 sentence: how this news is relevant to the applicant's cover letter — be specific and actionable, max 120 chars>"
        }
      ]
    }
  ]` : ''}
}`;
}
