import { randomUUID } from 'node:crypto';
import { ensureApprovalLink } from './order-approval.mjs';

// Resend retains idempotency keys for 24 hours. Leave a safety margin and
// require manual review after 23 hours if acceptance is still uncertain.
const RETRY_WINDOW_MS = 23 * 60 * 60 * 1000;
const CLAIM_LEASE_MS = 2 * 60 * 1000;

function logFailure(reason, extra = {}) {
  // Do not print addresses, messages, customer data, headers or credentials.
  console.error('Catering notification failed', JSON.stringify({ reason, ...extra }));
}

function emailText(order, approvalUrl) {
  const flavors = new Map();
  for (const group of order.flavors) {
    flavors.set(group.flavor, (flavors.get(group.flavor) || 0) + group.quantity);
  }
  return [
    `New Runty Bundts catering order #${order.order_number}`,
    '',
    'Status at submission: Awaiting Approval',
    `Customer: ${order.customer_name}`,
    `Email: ${order.customer_email}`,
    `Event date: ${order.event_date}`,
    `Location: ${order.event_location}`,
    `Package: ${order.package_name}`,
    `Cake size: ${order.cake_size === 2 ? 'Minis (2 inch)' : 'Regulars (4 inch)'}`,
    `Total cakes: ${order.quantity}`,
    '',
    'Flavors:',
    ...Array.from(flavors, ([flavor, quantity]) => `${quantity} × ${flavor}`),
    '',
    `Notes: ${order.notes || 'No additional notes.'}`,
    '',
    'This order is saved in Supabase and needs review.',
    '',
    'Review and approve this order (private link, expires in 48 hours — do not forward):',
    approvalUrl,
    '',
    'No date has been reserved and no payment has been taken.',
    'Reply to this email to contact the customer.'
  ].join('\n');
}

export async function notifyCooper(order, database) {
  if (order.notification_status === 'sent') return { status: 'sent' };

  const key = process.env.RESEND_API_KEY;
  const from = process.env.ORDER_FROM_EMAIL;
  const to = process.env.COOPER_EMAIL;
  if (!key || !from || !to) {
    logFailure('email_configuration_missing', {
      keyConfigured: Boolean(key), senderConfigured: Boolean(from),
      recipientConfigured: Boolean(to)
    });
    return { status: 'pending' };
  }
  if (!['pending', 'sending', 'failed'].includes(order.notification_status)) {
    logFailure('notification_migration_required');
    return { status: 'failed' };
  }

  const firstAttempt = order.notification_first_attempted_at;
  const now = Date.now();
  if (firstAttempt && (!Number.isFinite(Date.parse(firstAttempt)) ||
      now - Date.parse(firstAttempt) >= RETRY_WINDOW_MS)) {
    logFailure('notification_manual_review_required');
    return { status: 'failed' };
  }

  // The approval link is created once per order and is stable afterwards, so
  // retried notifications send the same payload under the same idempotency key.
  let approvalUrl;
  try {
    approvalUrl = await ensureApprovalLink(order, database);
  } catch (error) {
    const known = /^approval_[a-z_]+$/.test(error?.message) ? error.message : null;
    logFailure(known || (error?.name === 'TimeoutError'
      ? 'approval_link_timeout' : 'approval_link_failed'));
    return {
      status: known === 'approval_secret_missing_or_too_short' ||
        known === 'approval_site_url_invalid' ? 'pending' : 'failed'
    };
  }

  const attemptId = randomUUID();
  let stage = 'claim_notification';
  async function patchNotification(filters, values) {
    const url = new URL('/rest/v1/orders', database.projectUrl);
    url.searchParams.set('submission_id', `eq.${order.submission_id}`);
    for (const [field, value] of Object.entries(filters)) {
      url.searchParams.set(field, value);
    }
    const response = await fetch(url, {
      method: 'PATCH',
      headers: { ...database.headers, Prefer: 'return=representation' },
      body: JSON.stringify(values), signal: AbortSignal.timeout(5000)
    });
    if (!response.ok) {
      logFailure('notification_database_update_failed', {
        stage, httpStatus: response.status
      });
      throw new Error('Notification database update failed.');
    }
    const result = await response.json();
    if (!Array.isArray(result)) throw new Error('Invalid notification response.');
    return result;
  }

  // Only the invocation holding this attempt's claim may mark its outcome.
  const claimFilter = {
    notification_status: 'eq.sending',
    notification_attempt_id: `eq.${attemptId}`
  };
  try {
    const leaseCutoff = new Date(now - CLAIM_LEASE_MS).toISOString();
    const claimed = await patchNotification({
      or: `(notification_status.in.(pending,failed),and(notification_status.eq.sending,notification_attempted_at.lt.${leaseCutoff}))`
    }, {
      notification_status: 'sending',
      notification_attempt_id: attemptId,
      notification_attempted_at: new Date(now).toISOString(),
      notification_first_attempted_at: firstAttempt || new Date(now).toISOString()
    });
    if (!claimed.length) return { status: 'pending' };

    stage = 'send_email';
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': `catering-order/${order.submission_id}`
      },
      body: JSON.stringify({
        from, to: [to], reply_to: order.customer_email,
        subject: `New catering order #${order.order_number} — Runty Bundts`,
        text: emailText(order, approvalUrl)
      }),
      signal: AbortSignal.timeout(8000)
    });
    if (!response.ok) {
      logFailure('email_provider_rejected_request', { httpStatus: response.status });
      throw new Error('Email provider rejected request.');
    }
    const result = await response.json();
    if (typeof result.id !== 'string' ||
        !/^[a-zA-Z0-9_-]{1,128}$/.test(result.id)) {
      throw new Error('Email acceptance could not be confirmed.');
    }

    stage = 'record_email_acceptance';
    const updated = await patchNotification(claimFilter, {
      notification_status: 'sent',
      notification_sent_at: new Date().toISOString(),
      notification_email_id: result.id
    });
    return { status: updated.length ? 'sent' : 'pending' };
  } catch (error) {
    logFailure(error.name === 'TimeoutError' ? 'notification_timeout' :
      'notification_attempt_failed', { stage });
    if (stage === 'send_email') {
      // A timeout can occur after Resend accepted the email. An unchanged retry
      // uses the same idempotency key and payload within the retry window.
      try {
        stage = 'record_email_failure';
        await patchNotification(claimFilter, { notification_status: 'failed' });
      } catch {
        // Preserve the order even if recording the email outcome also fails.
      }
    }
    return { status: stage === 'record_email_acceptance' ? 'pending' : 'failed' };
  }
}
