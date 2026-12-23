import { expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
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
  ['an interrupt', 'setInterval(() => {}, 1000)'],
  [
    'successful exit after an interrupt',
    'process.on("SIGINT", () => process.exit(0)); setInterval(() => {}, 1000)',
  ],
  ['an ignored interrupt', 'process.on("SIGINT", () => {}); setInterval(() => {}, 1000)'],
])('a build deadline is a timeout after %s', async (_name, source) => {
  const { run } = fixture();
  await expect(run(command(source), 500)).rejects.toMatchObject({
    message: 'Build step timed out after 0.5 seconds',
    exitCode: 124,
    timeoutMs: 500,
  });
});

// Like swift-driver: the compiler has its own process group and is stopped only on SIGINT.
const driver = (pidFile) =>
  command(`
    const compiler = Bun.spawn(['/bin/sleep', '30'], { detached: true });
    process.on('SIGINT', () => { compiler.kill('SIGKILL'); process.exit(130); });
    await Bun.write(${JSON.stringify(pidFile)}, String(compiler.pid));
    setInterval(() => {}, 1000);
  `);

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const until = async (check) => {
  for (let attempt = 0; attempt < 100 && !(await check()); attempt++) await Bun.sleep(20);
  return check();
};

test.each(['timeout', 'cancellation'])('a build %s stops the compiler it started', async (stop) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'slack-process-'));
  const pidFile = path.join(directory, 'compiler.pid');
  const { controller, run } = fixture();
  let compiler;
  try {
    const build = run(driver(pidFile), stop === 'timeout' ? 2000 : 30000).catch((error) => error);
    expect(await until(() => Bun.file(pidFile).exists())).toBe(true);
    compiler = Number(await Bun.file(pidFile).text());
    expect(alive(compiler)).toBe(true);
    if (stop === 'cancellation') controller.abort();
    expect((await build).message).toBe(
      stop === 'timeout' ? 'Build step timed out after 2 seconds' : 'cancelled'
    );
    expect(await until(() => !alive(compiler))).toBe(true);
  } finally {
    if (compiler && alive(compiler)) process.kill(compiler, 'SIGKILL');
    await rm(directory, { recursive: true, force: true });
  }
});

test('a captured native timeout still ends with SIGTERM', async () => {
  const { run } = fixture();
  const result = await run(
    command(`
      for (const name of ['SIGINT', 'SIGTERM'])
        process.on(name, () => { console.log(name); process.exit(3); });
      setInterval(() => {}, 1000);
    `),
    1000,
    true
  );
  expect(result).toEqual({ code: 3, text: 'SIGTERM\n' });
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
