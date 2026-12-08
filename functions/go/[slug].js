/**
 * GET /go/{slug}?s={platform} → 302 to the landing page with UTM tags.
 *
 * Social posts (the ssurd-promo-bot Worker) link here instead of to a raw
 * workers.dev URL: the link stays on the product domain, so it reads as a real
 * product link on X and every click is attributable in GA4 by campaign.
 * The target is always this site — no user-supplied destination, no open redirect.
 */

export async function onRequestGet({ params, request }) {
  const url = new URL(request.url);
  const slug = String(params.slug || '')
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '')
    .slice(0, 40) || 'social';
  const platform = (url.searchParams.get('s') || 'unknown')
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '')
    .slice(0, 20) || 'unknown';

  const target = new URL('/', url.origin);
  target.searchParams.set('utm_source', platform);
  target.searchParams.set('utm_medium', 'social');
  target.searchParams.set('utm_campaign', slug);

  return new Response(null, {
    status: 302,
    headers: {
      Location: target.toString(),
      'Cache-Control': 'public, max-age=300',
    },
  });
}
