import { expect, test } from 'bun:test';
import { createProcessRunner } from './slack-process.mjs';

const command = (source) => [process.execPath, '-e', source];

function fixture() {
  const controller = new AbortController();
  const run = createProcessRunner({
    signal: controller.signal,
    checkCancelled: () => {
      if (controller.signal.aborted) throw new Error('cancelled');
    },
  });
  return { controller, run };
}

test('captured native output retains its nonzero exit code and spawn notification', async () => {
  const { run } = fixture();
  let spawned = 0;
  expect(
    await run(command('console.log("partial receipt"); process.exit(3)'), 2000, true, () => {
      spawned++;
    })
  ).toEqual({ code: 3, text: 'partial receipt\n' });
  expect(spawned).toBe(1);
});

test('ordinary build failure retains the compiler exit code', async () => {
  const { run } = fixture();
  await expect(run(command('process.exit(7)'), 2000)).rejects.toMatchObject({
    message: 'Build step exited 7',
    exitCode: 7,
  });
});

test.each([
  ['signal termination', 'setInterval(() => {}, 1000)'],
  [
    'successful exit after termination',
    'process.on("SIGTERM", () => process.exit(0)); setInterval(() => {}, 1000)',
  ],
])('a build deadline is a timeout after %s', async (_name, source) => {
  const { run } = fixture();
  await expect(run(command(source), 500)).rejects.toMatchObject({
    message: 'Build step timed out after 0.5 seconds',
    exitCode: 124,
    timeoutMs: 500,
  });
});

test('a captured native timeout retains the process result and partial output', async () => {
  const { run } = fixture();
  const result = await run(
    command('console.log("partial receipt"); setInterval(() => {}, 1000)'),
    500,
    true
  );
  expect(result.code).not.toBe(0);
  expect(result.text).toBe('partial receipt\n');
});

test('pre-cancelled work never spawns a process', async () => {
  const { controller, run } = fixture();
  controller.abort();
  let spawned = false;
  await expect(
    run(command('process.exit(0)'), 2000, false, () => {
      spawned = true;
    })
  ).rejects.toThrow('cancelled');
  expect(spawned).toBe(false);
});

test('cancellation during a build stays distinct from a timeout', async () => {
  const { controller, run } = fixture();
  const timer = setTimeout(() => controller.abort(), 100);
  try {
    await expect(run(command('setInterval(() => {}, 1000)'), 2000)).rejects.toThrow('cancelled');
  } finally {
    clearTimeout(timer);
  }
});
