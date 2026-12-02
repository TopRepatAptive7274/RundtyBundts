import { PaymentError, UUID, errorReply, json, readPost, rpc, stripeClient, stripeMode } from '../lib/payment-core.mjs';

export default async function handler(request) {
  try {
    const body = await readPost(request, 4096);
    if (!body || typeof body.sessionId !== 'string' || !/^cs_[A-Za-z0-9_]{10,240}$/.test(body.sessionId)) throw new PaymentError('No checkout reference was found.', 400);
    const session = await stripeClient().checkout.sessions.retrieve(body.sessionId);
    const id = session.metadata?.payment_request_id;
    if (!UUID.test(id || '')) throw new PaymentError('This checkout does not belong to a bakery order.', 404);
    const record = await rpc('payment_request_details', { p_id: id });
    if (!record || record.mode !== stripeMode() || record.stripe_session_id !== session.id || record.order_id !== session.metadata?.order_id) throw new PaymentError('Checkout confirmation is unavailable.', 404);
    return json(200, {
      paid: record.state === 'paid', orderNumber: record.order.order_number,
      submissionId: record.order.submission_id, paymentStatus: record.order.payment_status, mode: record.mode
    });
  } catch (error) { return errorReply(error); }
}
