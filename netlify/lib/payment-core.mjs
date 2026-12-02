import Stripe from 'stripe';
import { createHash, createHmac } from 'node:crypto';

export class PaymentError extends Error {
  constructor(message, status = 503) { super(message); this.status = status; }
}
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const TOKEN = /^[0-9a-f]{64}$/;
export const hashToken = token => createHash('sha256').update(token).digest('hex');

export function json(status, body) {
  return Response.json(body, { status, headers: { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } });
}
export async function readPost(request, limit = 65536) {
  if (request.method !== 'POST') throw new PaymentError('Only POST requests are accepted.', 405);
  if (request.headers.get('origin') !== new URL(request.url).origin) throw new PaymentError('Open this page on the bakery website.', 403);
  if (!request.headers.get('content-type')?.includes('application/json')) throw new PaymentError('Send the request as JSON.', 415);
  const raw = await request.text();
  if (new TextEncoder().encode(raw).length > limit) throw new PaymentError('The request is too large.', 413);
  try { return JSON.parse(raw); } catch { throw new PaymentError('The request could not be read.', 400); }
}
export function siteUrl() {
  let url;
  try { url = new URL(process.env.SITE_URL); } catch { throw new PaymentError('The payment website is not configured.'); }
  if (url.protocol !== 'https:' || url.username || url.password) throw new PaymentError('The payment website is not configured.');
  return url;
}
export function stripeClient() {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key || !/^sk_(test|live)_/.test(key)) throw new PaymentError('Stripe payments are not connected yet.');
  return new Stripe(key, {
    apiVersion: '2025-02-24.acacia', httpClient: Stripe.createFetchHttpClient(),
    maxNetworkRetries: 0, timeout: 8000
  });
}
export function stripeMode() {
  const key = process.env.STRIPE_SECRET_KEY || '';
  if (!/^sk_(test|live)_/.test(key)) throw new PaymentError('Stripe payments are not connected yet.');
  return key.startsWith('sk_live_') ? 'live' : 'test';
}
export function cakeTaxCode() {
  const code = process.env.STRIPE_CAKE_TAX_CODE;
  if (!/^txcd_\d+$/.test(code || '')) {
    console.error('Payment configuration missing', JSON.stringify({ setting: 'STRIPE_CAKE_TAX_CODE' }));
    throw new PaymentError('Online payments are not ready yet. Please contact the bakery.');
  }
  return code;
}
export async function database(path, options = {}) {
  const url = process.env.SUPABASE_URL, secret = process.env.SUPABASE_SECRET_KEY;
  if (!url || !secret) throw new PaymentError('Payment records are not configured yet.');
  let response;
  try {
    response = await fetch(new URL(`/rest/v1/${path}`, url), {
      ...options,
      headers: {
        apikey: secret, 'Content-Type': 'application/json',
        ...(!secret.startsWith('sb_secret_') ? { Authorization: `Bearer ${secret}` } : {}),
        ...options.headers
      }, signal: AbortSignal.timeout(5000)
    });
  } catch { throw new PaymentError('Payment records are temporarily unavailable. Please retry.'); }
  if (!response.ok) {
    let problem;
    try { problem = await response.json(); } catch { problem = {}; }
    const code = typeof problem?.code === 'string' && /^(?:[A-Z0-9]{5}|PGRST\d{3})$/.test(problem.code) ? problem.code : null;
    const operation = path.startsWith('rpc/') && /^rpc\/[a-z_]{1,64}$/.test(path) ? path.slice(4) : 'order_lookup';
    console.error('Payment database request failed', JSON.stringify({ httpStatus: response.status, code, operation }));
    throw new PaymentError('Payment records are temporarily unavailable. Please retry.');
  }
  return response.status === 204 ? null : response.json();
}
export const rpc = (name, values) => database(`rpc/${name}`, { method: 'POST', body: JSON.stringify(values) });

export function paymentToken(order) {
  const secret = process.env.ORDER_PAYMENT_SECRET;
  if (typeof secret !== 'string' || secret.length < 32) throw new PaymentError('Customer payment links are not configured yet.');
  return createHmac('sha256', secret)
    .update(`customer-payment:v1:${order.id}:${new Date(order.payment_expires_at).toISOString()}`)
    .digest('hex');
}
export async function ensurePaymentLink(orderId) {
  const order = await rpc('prepare_customer_payment_link', { p_order_id: orderId, p_mode: stripeMode() });
  if (!order) throw new PaymentError('This order is not available for payment.', 409);
  const token = paymentToken(order);
  const saved = await rpc('set_customer_payment_hash', { p_order_id: orderId, p_hash: hashToken(token) });
  if (!saved) throw new PaymentError('This payment link needs the bakery’s attention.', 409);
  const url = new URL('/pay-order.html', siteUrl());
  url.searchParams.set('order', orderId); url.hash = new URLSearchParams({ token }).toString();
  return { url: url.href, order };
}
export function errorReply(error) {
  console.error('Payment request failed', JSON.stringify({ reason: error instanceof PaymentError ? 'request_unavailable' : 'provider_request_failed' }));
  return json(error instanceof PaymentError ? error.status : 503, {
    error: error instanceof PaymentError ? error.message : 'Stripe could not confirm this request. Please retry without placing another order.'
  });
}
