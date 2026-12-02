import { createHmac, createHash } from 'node:crypto';

export function hashApprovalToken(token) {
  return createHash('sha256').update(token).digest('hex');
}

function approvalToken(order, secret) {
  const expires = new Date(order.approval_expires_at).toISOString();
  return createHmac('sha256', secret)
    .update(`catering-approval:v1:${order.id}:${expires}`)
    .digest('hex');
}

export function approvalConfiguration() {
  const secret = process.env.ORDER_APPROVAL_SECRET;
  if (typeof secret !== 'string' || secret.length < 32) {
    throw new Error('approval_secret_missing_or_too_short');
  }
  let site;
  // SITE_URL overrides Netlify's built-in production URL when set.
  try { site = new URL(process.env.SITE_URL || process.env.URL); } catch {
    throw new Error('approval_site_url_invalid');
  }
  if (site.protocol !== 'https:' || site.username || site.password) {
    throw new Error('approval_site_url_invalid');
  }
  return { secret, site };
}

export async function ensureApprovalLink(order, database) {
  const { secret, site } = approvalConfiguration();
  let saved = order;
  async function databaseRequest(url, options = {}) {
    const response = await fetch(url, {
      ...options,
      headers: { ...database.headers, Prefer: 'return=representation' },
      signal: AbortSignal.timeout(5000)
    });
    if (!response.ok) throw new Error('approval_link_database_update_failed');
    const result = await response.json();
    if (!Array.isArray(result)) throw new Error('approval_link_database_response_invalid');
    return result;
  }
  if (!saved.approval_expires_at) {
    const expires = new Date(Date.now() + 48 * 60 * 60 * 1000).toISOString();
    const token = approvalToken({ ...order, approval_expires_at: expires }, secret);
    const url = new URL('/rest/v1/orders', database.projectUrl);
    url.searchParams.set('id', `eq.${order.id}`);
    url.searchParams.set('status', 'eq.Awaiting Approval');
    url.searchParams.set('approval_expires_at', 'is.null');
    url.searchParams.set('approval_used_at', 'is.null');
    [saved] = await databaseRequest(url, {
      method: 'PATCH',
      body: JSON.stringify({
        approval_expires_at: expires,
        approval_token_hash: hashApprovalToken(token)
      })
    });
    // A concurrent invocation may already have initialized the link.
    if (!saved) {
      const lookup = new URL('/rest/v1/orders', database.projectUrl);
      lookup.searchParams.set('id', `eq.${order.id}`);
      lookup.searchParams.set('select', '*');
      [saved] = await databaseRequest(lookup);
    }
  }
  if (!saved || saved.status !== 'Awaiting Approval' || saved.approval_used_at ||
      !Number.isFinite(Date.parse(saved.approval_expires_at)) ||
      Date.parse(saved.approval_expires_at) <= Date.now()) {
    throw new Error('approval_link_unavailable');
  }
  const token = approvalToken(saved, secret);
  if (hashApprovalToken(token) !== saved.approval_token_hash) {
    throw new Error('approval_link_secret_changed');
  }
  const url = new URL('/approve-order.html', site);
  url.searchParams.set('order', saved.id);
  url.hash = new URLSearchParams({ token }).toString();
  return url.href;
}

export function parseQuoteCents(value) {
  if (typeof value !== 'string' || value.length > 16) return null;
  const quote = value.trim();
  if (!/^\d{1,7}(?:\.\d{1,2})?$/.test(quote)) return null;
  const [whole, fraction = ''] = quote.split('.');
  const cents = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
  return Number.isSafeInteger(cents) && cents > 0 && cents <= 99999999 ? cents : null;
}
