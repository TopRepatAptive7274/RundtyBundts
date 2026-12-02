import { cp, mkdir, rm, access } from 'node:fs/promises';
import { resolve } from 'node:path';

// Publish only website files, not backend source, tests, SQL or dependencies.
const output = resolve('dist');
await rm(output, { recursive: true, force: true });
await mkdir(output, { recursive: true });
for (const file of ['index.html', 'approve-order.html', 'pay-order.html', 'payment-result.html', '_headers']) {
  await cp(file, resolve(output, file));
}
await cp('assets', resolve(output, 'assets'), { recursive: true });
try {
  await access('RundtyBundts_files');
  await cp('RundtyBundts_files', resolve(output, 'RundtyBundts_files'), { recursive: true });
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}
