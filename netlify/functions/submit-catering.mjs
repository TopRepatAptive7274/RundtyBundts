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
    PGRST302: 'database_authentication_required',
