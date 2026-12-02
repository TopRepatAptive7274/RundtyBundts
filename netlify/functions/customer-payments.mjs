import { PaymentError, UUID, TOKEN, errorReply, hashToken, json, readPost, rpc, stripeMode } from '../lib/payment-core.mjs';
import { billingAddress, startPayment } from '../lib/stripe-payments.mjs';

export default async function handler(request) {
  try {
    const body = await readPost(request, 8192);
    if (!body || !UUID.test(body.orderId || '') || !TOKEN.test(body.token || '') || !['preview', 'pay'].includes(body.action)) {
      throw new PaymentError('Reopen the private payment link from your order email.', 400);
    }
    const order = await rpc('customer_payment_order', { p_order_id: body.orderId, p_hash: hashToken(body.token) });
    if (!order) throw new PaymentError('This payment link is invalid, expired, or unavailable.', 410);
    if (order.payment_mode && order.payment_mode !== stripeMode()) throw new PaymentError('This order belongs to a different Stripe test/live environment. Contact the bakery.', 409);
    const deadline = `${new Date(Date.parse(`${order.event_date}T00:00:00Z`) - 3 * 86400000).toISOString().slice(0, 10)}T23:59:59Z`;
    if (body.action === 'preview') {
      const active = order.active_payment;
      return json(200, {
        orderNumber: order.order_number, totalCents: order.approved_total_cents, mode: stripeMode(),
        paidBaseCents: order.payment_base_paid_cents, paidGrossCents: order.payment_total_paid_cents,
        paymentStatus: order.payment_status, dueDate: deadline.slice(0, 10),
        depositCents: Math.ceil(order.approved_total_cents / 2),
        depositAvailable: order.approved_total_cents >= 100 && !order.payment_base_paid_cents && Date.parse(deadline) > Date.now(),
        activeKind: active?.kind || null, activeUrl: active?.payment_url || null
      });
    }
    const kinds = { full: 'catering_full', deposit: 'catering_deposit', balance: 'catering_balance' };
    const address = billingAddress(body.address);
    if (!kinds[body.choice] || !address) throw new PaymentError('Choose a payment option and complete your billing address for sales tax.', 400);
    return json(200, await startPayment(order, kinds[body.choice], address));
  } catch (error) { return errorReply(error); }
}
