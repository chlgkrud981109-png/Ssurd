/**
 * GET /api/company-news?companies=A,B,C
 * Public endpoint behind the pre-analysis news panel on write.html.
 *
 * Google News RSS is the primary source, but Google fairly often bot-blocks
 * Worker IPs (HTML instead of XML) or times out. A news panel that silently
 * renders nothing costs conversions, so each company falls back to the
 * Hacker News Algolia API (open, no key) and the result — empty or not — is
 * cached at the edge for 15 minutes so one bad minute doesn't hit every visitor.
 */

const CACHE_TTL_SECONDS = 900;
const PER_SOURCE_TIMEOUT_MS = 5000;

export async function onRequestGet({ request }) {
  const headers = {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'public, max-age=300',
  };

  const url = new URL(request.url);
  const companiesParam = url.searchParams.get('companies');
  if (!companiesParam) {
    return new Response(JSON.stringify({ ok: false, error: 'No companies specified' }), { status: 400, headers });
  }

  const companies = companiesParam.split(',').slice(0, 3).map(c => c.trim()).filter(Boolean);

  const results = await Promise.all(companies.map(async (name) => {
    const cacheKey = new Request(
      `https://ssurd.pages.dev/api/company-news?companies=${encodeURIComponent(name)}`,
      { method: 'GET' }
    );
    try {
      const hit = await caches.default.match(cacheKey);
      if (hit) {
        const cached = await hit.json();
        return { ...cached, company: name, _cached: true };
      }
    } catch { /* cache is best-effort */ }

    const result = await fetchNews(name);

    try {
      await caches.default.put(cacheKey, new Response(JSON.stringify(result), {
        headers: { 'Content-Type': 'application/json', 'Cache-Control': `max-age=${CACHE_TTL_SECONDS}` },
      }));
    } catch { /* cache is best-effort */ }

    return result;
  }));

  return new Response(JSON.stringify({ ok: true, data: results }), { headers });
}

export async function onRequestOptions() {
  return new Response(null, {
    headers: {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    },
  });
}

// ── Source chain ────────────────────────────────────────────────────────────

async function fetchNews(name) {
  const errors = [];

  try {
    const news = await fromGoogleNews(name);
    if (news.length) return { company: name, news, _source: 'google' };
  } catch (e) { errors.push(`google: ${e.message}`); }

  try {
    const news = await fromHackerNews(name);
    if (news.length) return { company: name, news, _source: 'hn' };
  } catch (e) { errors.push(`hn: ${e.message}`); }

  return { company: name, news: [], _debug: errors.length ? { errors } : undefined };
}

async function fromGoogleNews(name) {
  const rssUrl = `https://news.google.com/rss/search?q=${encodeURIComponent(name)}&hl=en-US&gl=US&ceid=US:en`;
  const res = await fetch(rssUrl, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (compatible; Googlebot/2.1)',
      'Accept': 'application/rss+xml, application/xml, text/xml, */*',
    },
    signal: AbortSignal.timeout(PER_SOURCE_TIMEOUT_MS),
  });
  const xml = await res.text();
  if (!res.ok || !xml.includes('<item>')) return [];

  const items = [];
  const itemRe = /<item>([\s\S]*?)<\/item>/g;
  let m;
  while ((m = itemRe.exec(xml)) !== null && items.length < 5) {
    const b = m[1];
    const title = (cdata(b, 'title') || plain(b, 'title') || '').trim();
    const link = plain(b, 'link') || plain(b, 'guid') || '';
    const pubDate = plain(b, 'pubDate') || '';
    const source = (cdata(b, 'source') || plain(b, 'source') || '').trim();
    if (title && link) items.push({ title: decodeEntities(title), url: link.trim(), source: decodeEntities(source), pubDate });
  }
  return items;
}

// Hacker News: real, linkable headlines; we keep only stories whose title
// actually names the company, so a passing mention doesn't become "company news".
async function fromHackerNews(name) {
  const res = await fetch(
    `https://hn.algolia.com/api/v1/search_by_date?query=${encodeURIComponent(name)}&tags=story&hitsPerPage=25`,
    { signal: AbortSignal.timeout(PER_SOURCE_TIMEOUT_MS) }
  );
  if (!res.ok) return [];
  const data = await res.json();
  const nameRe = new RegExp(`\\b${escapeRegExp(name)}\\b`, 'i');
  return (data.hits || [])
    .filter(h => h.title && nameRe.test(h.title) && (h.points || 0) >= 10 && !/^(ask|show|tell) hn\b/i.test(h.title))
    .slice(0, 5)
    .map(h => ({
      title: h.title,
      url: h.url || `https://news.ycombinator.com/item?id=${h.objectID}`,
      source: h.url ? safeHost(h.url) : 'news.ycombinator.com',
      pubDate: h.created_at || '',
    }));
}

// ── helpers ─────────────────────────────────────────────────────────────────

function cdata(block, tag) {
  const m = new RegExp(`<${tag}[^>]*><!\\[CDATA\\[([\\s\\S]*?)\\]\\]></${tag}>`).exec(block);
  return m ? m[1] : '';
}

function plain(block, tag) {
  const m = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`).exec(block);
  return m ? m[1].replace(/<[^>]+>/g, '').trim() : '';
}

function decodeEntities(str) {
  return String(str)
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&');
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function safeHost(u) {
  try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return ''; }
}
