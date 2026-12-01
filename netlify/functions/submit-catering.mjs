const PACKAGES = new Map([
  ['big-bundtch', { name: 'Big Bundtch', size: 2, quantity: 100 }],
  ['bigger-batch', { name: 'Bigger Batch', size: 2, quantity: 200 }],
  ['biggest-bundtle', { name: 'Biggest Bundtle', size: 2, quantity: 250 }],
  ['custom-catering', { name: 'Custom amount' }]
]);

const FLAVORS = new Set([
  'Brown Butter Pumpkin', 'Raspberry Cheesecake', 'Rootbeer Float',
  'Dark Chocolate Blueberry', 'Coconut Lime', 'Key Lime Pie',
  'Lemon Glazed', 'Lemon Blueberry', 'S’mores'
]);

function reply(status, body) {
  return Response.json(body, {
    status,
    headers: { 'Cache-Control': 'no-store' }
  });
}

function validText(value, maximum) {
  return typeof value === 'string' &&
    value.trim().length > 0 && value.length <= maximum;
}

function validEventDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const event = new Date(`${value}T00:00:00Z`);
  if (!Number.isFinite(event.getTime()) ||
      event.toISOString().slice(0, 10) !== value) return false;

  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Denver', year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(new Date());
  const part = type => parts.find(item => item.type === type).value;
  const earliest = new Date(`${part('year')}-${part('month')}-${part('day')}T00:00:00Z`);
  earliest.setUTCDate(earliest.getUTCDate() + 14);
  return event >= earliest;
}

function validateOrder(order) {
  if (!order || typeof order !== 'object') return false;
  const pkg = PACKAGES.get(order.packageId);
  const size = Number(order.size);
  if (!pkg || ![2, 4].includes(size)) return false;
  if (!Number.isInteger(order.quantity) ||
      order.quantity < 1 || order.quantity > 100000) return false;
  if (pkg.quantity &&
      (order.quantity !== pkg.quantity || size !== pkg.size)) return false;
  if (!validText(order.name, 100) || !validText(order.email, 180) ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(order.email.trim()) ||
      !validText(order.location, 200) || !validEventDate(order.date)) return false;
  if (order.notes !== undefined &&
      (typeof order.notes !== 'string' || order.notes.length > 2000)) return false;

  const step = size === 2 ? 50 : 16;
  const groupCount = Math.max(1, Math.floor(order.quantity / step));
  if (!Array.isArray(order.groups) || order.groups.length !== groupCount) return false;
  return order.groups.every((group, index) => {
    const expected = index === groupCount - 1
      ? order.quantity - step * (groupCount - 1) : step;
    return group && FLAVORS.has(group.flavor) && group.quantity === expected;
  });
}

function sameOrder(saved, row) {
  // Supabase JSONB may return object properties in a different order.
  const { flavors, status, ...fields } = row;
  return Object.entries(fields).every(([key, value]) => saved[key] === value) &&
    Array.isArray(saved.flavors) && saved.flavors.length === flavors.length &&
    flavors.every((group, index) =>
      saved.flavors[index]?.flavor === group.flavor &&
      saved.flavors[index]?.quantity === group.quantity);
}

async function databaseError(response, stage) {
  let body;
  try { body = await response.json(); } catch { body = {}; }
  // Never log raw database messages, details, hints, headers, URLs or orders.
  // PostgreSQL details can contain the entire rejected customer record.
  const code = typeof body?.code === 'string' &&
    /^(?:[0-9A-Z]{5}|PGRST\d{3})$/.test(body.code) ? body.code : null;
  const reasons = {
    '42501': 'database_permission_denied',
    '42P01': 'orders_table_missing',
    '42703': 'database_column_missing',
    '42P10': 'submission_id_unique_index_missing',
    '23502': 'required_database_column_missing_value',
    '23503': 'database_foreign_key_failed',
    '23505': 'database_unique_constraint_failed',
    '23514': 'database_check_constraint_failed',
    '22P02': 'invalid_database_value',
    PGRST204: 'column_missing_from_schema_cache',
    PGRST205: 'table_missing_from_schema_cache',
    PGRST301: 'database_token_invalid',
    PGRST302: 'database_authentication_required'
  };
  const reason = (code && reasons[code]) ||
    (response.status === 401 || response.status === 403
      ? 'database_authentication_failed'
      : response.status === 404 ? 'database_endpoint_not_found'
        : 'database_request_failed');
  console.error(JSON.stringify({
    event: 'catering_database_error',
    stage,
    httpStatus: response.status,
    code,
    reason
  }));
  const error = new Error(reason);
  error.logged = true;
  return error;
}

export default async function handler(request) {
  if (request.method !== 'POST') {
    return reply(405, { error: 'Only POST requests are accepted.' });
  }
  const origin = request.headers.get('origin');
  if (origin && origin !== new URL(request.url).origin) {
    return reply(403, { error: 'Submission origin is not allowed.' });
  }
  if (!request.headers.get('content-type')?.includes('application/json')) {
    return reply(415, { error: 'Send the order as JSON.' });
  }

  const raw = await request.text();
  if (new TextEncoder().encode(raw).length > 65536) {
    return reply(413, { error: 'The order is too large.' });
  }
  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    return reply(400, { error: 'The order could not be read.' });
  }
  const { submissionId, order } = body || {};
  if (typeof submissionId !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(submissionId) ||
      !validateOrder(order)) {
    return reply(400, {
      error: 'Please check your contact details, date, package, and flavors.'
    });
  }

  const projectUrl = process.env.SUPABASE_URL;
  const secret = process.env.SUPABASE_SECRET_KEY;
  if (!projectUrl || !secret) {
    console.error(JSON.stringify({
      event: 'catering_database_error',
      stage: 'configuration',
      reason: 'database_environment_missing'
    }));
    return reply(503, {
      error: 'Order submission is not configured yet. Please try again later.'
    });
  }
  const row = {
    submission_id: submissionId,
    customer_name: order.name.trim(),
    customer_email: order.email.trim(),
    event_date: order.date,
    event_location: order.location.trim(),
    package_id: order.packageId,
    package_name: PACKAGES.get(order.packageId).name,
    cake_size: Number(order.size),
    quantity: order.quantity,
    flavors: order.groups.map(({ flavor, quantity }) => ({ flavor, quantity })),
    notes: (order.notes || '').trim(),
    category: 'catering',
    status: 'Awaiting Approval'
  };
  const headers = {
    apikey: secret,
    'Content-Type': 'application/json',
    // Modern secret keys are exchanged by Supabase's gateway.
    // Legacy service_role JWTs also need a bearer authorization header.
    ...(!secret.startsWith('sb_secret_') ? { Authorization: `Bearer ${secret}` } : {})
  };

  try {
    const insertUrl = new URL('/rest/v1/orders', projectUrl);
    insertUrl.searchParams.set('on_conflict', 'submission_id');
    const response = await fetch(insertUrl, {
      method: 'POST',
      headers: {
        ...headers,
        Prefer: 'resolution=ignore-duplicates,return=representation'
      },
      body: JSON.stringify(row),
      signal: AbortSignal.timeout(10000)
    });
    if (!response.ok) throw await databaseError(response, 'insert');
    const rows = await response.json();
    let saved = Array.isArray(rows) ? rows[0] : undefined;

    if (!saved) {
      const lookupUrl = new URL('/rest/v1/orders', projectUrl);
      lookupUrl.searchParams.set('submission_id', `eq.${submissionId}`);
      lookupUrl.searchParams.set('select', '*');
      const lookup = await fetch(lookupUrl, {
        headers, signal: AbortSignal.timeout(10000)
      });
      if (!lookup.ok) throw await databaseError(lookup, 'lookup');
      [saved] = await lookup.json();
      if (!saved) throw new Error('order_not_found_after_insert');
      if (!sameOrder(saved, row)) {
        return reply(409, {
          error: 'This submission ID already belongs to a different order.'
        });
      }
    }
    if (!saved.order_number || typeof saved.status !== 'string') {
      throw new Error('invalid_database_response');
    }
    return reply(200, {
      orderNumber: saved.order_number, status: saved.status
    });
  } catch (error) {
    if (!error?.logged) {
      console.error(JSON.stringify({
        event: 'catering_database_error',
        stage: 'request',
        reason: error?.name === 'TimeoutError' ? 'database_timeout'
          : /^[a-z_]+$/.test(error?.message || '') ? error.message
            : 'database_unreachable'
      }));
    }
    return reply(503, {
      error: 'We could not confirm your submission. Please retry without changing the order.'
    });
  }
}
