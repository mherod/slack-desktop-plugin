// Reproduce the history policy's deterministic edge cases without opening Slack.
// Run with: bun scripts/debug-history-recovery.ts
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const sourcePath = fileURLToPath(new URL('../skills/slack-desktop/scripts/native/SlackHistory.swift', import.meta.url));
const testPath = new URL('../skills/slack-desktop/scripts/slack-history.test.mjs', import.meta.url);
const source = await readFile(sourcePath, 'utf8');
const tests = await readFile(testPath, 'utf8');
const cases = tests.match(/const assertions = String\.raw`([\s\S]*?)`;/)?.[1];
if (!cases) throw new Error('The native history test cases could not be located');
const directory = await mkdtemp(path.join(tmpdir(), 'slack-history-diagnostic-'));
const main = path.join(directory, 'main.swift');
const binary = path.join(directory, 'checks');
const profile = path.join(directory, 'coverage.profdata');
await writeFile(main, cases);

async function run(args: string[], extraEnv: Record<string, string> = {}, timeout = 60000) {
  const process = Bun.spawn(args, { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', env: {...Bun.env, ...extraEnv} });
  const output = new Response(process.stdout).text();
  const errors = new Response(process.stderr).text();
  const timer = setTimeout(() => process.kill('SIGKILL'), timeout);
  try {
    const [code, stdout, stderr] = await Promise.all([process.exited, output, errors]);
    return {code, stdout, stderr};
  } finally { clearTimeout(timer); }
}
async function compile(input: string, coverage = false) {
  const result = await run(['/usr/bin/xcrun', 'swiftc', '-swift-version', '5',
    '-module-cache-path', path.join(directory, 'modules'),
    ...(coverage ? ['-profile-generate', '-profile-coverage-mapping'] : []),
    input, main, '-o', binary]);
  if (result.code !== 0) throw new Error(`Native diagnostic did not compile: ${result.stderr}`);
}

await compile(sourcePath, true);
const baseline = await run([binary], {LLVM_PROFILE_FILE: path.join(directory, 'coverage.profraw')}, 5000);
if (baseline.code !== 0) throw new Error(`History baseline failed: ${baseline.stderr}`);
console.log(baseline.stdout.trim());
const merged = await run(['/usr/bin/xcrun', 'llvm-profdata', 'merge', '-sparse', path.join(directory, 'coverage.profraw'), '-o', profile]);
if (merged.code !== 0) throw new Error(merged.stderr);
const exported = await run(['/usr/bin/xcrun', 'llvm-cov', 'export', binary, `-instr-profile=${profile}`]);
if (exported.code !== 0) throw new Error(exported.stderr);
const coverage = JSON.parse(exported.stdout).data.flatMap((item: {files: unknown[]}) => item.files)
  .find((file: {filename: string}) => file.filename === sourcePath);
if (!coverage) throw new Error('Coverage omitted the actual history policy');
console.log(JSON.stringify({source: path.basename(sourcePath), sha256: createHash('sha256').update(source).digest('hex'), coverage: coverage.summary}));

const mutations = [
  {name: 'capture retry bound', from: 'for attempt in 1...2', to: 'for attempt in 1...3'},
  {name: 'captured URL identity', from: 'page.capturedURL == expectedURL', to: 'true'},
  {name: 'observed URL identity', from: 'page.observedURL == expectedURL', to: 'true'},
  {name: 'capture title equality', from: 'if page.capturedTitle == page.observedTitle', to: 'if true'},
  {name: 'capture identity presence', from: '!page.capturedTitle.isEmpty, !page.observedTitle.isEmpty', to: 'true'},
  {name: 'capture pause guard', from: 'if attempt < 2 { try pause() }', to: 'if false { try pause() }'},
  {name: 'capture deadline', from: 'guard now() < deadline else', to: 'guard true else', all: true},
  {name: 'older direction', from: 'if target < oldest { return "older" }', to: 'if target < oldest { return "newer" }'},
  {name: 'newer direction', from: 'if target > newest { return "newer" }', to: 'if target > newest { return "older" }'},
  {name: 'interior gap', from: '  return nil\n}', to: '  return "older"\n}'},
  {name: 'boundary format', from: 'guard timestamp(boundary),', to: 'guard true,'},
  {name: 'input bound validation', from: '(0...20).contains(maxScrolls)', to: 'true'},
  {name: 'empty inventory', from: '!ids.isEmpty,', to: 'true,'},
  {name: 'timestamp inventory', from: 'ids.allSatisfy(timestamp)', to: 'true'},
  {name: 'ordered inventory', from: 'ids == ids.sorted()', to: 'true'},
  {name: 'unique inventory', from: 'Set(ids).count == ids.count', to: 'true'},
  {name: 'scope error propagation', from: 'let rows = try read()', to: 'let rows = (try? read()) ?? []'},
  {name: 'scroll limit', from: 'scrolls < maxScrolls', to: 'true', all: true},
  {name: 'deadline', from: 'now() < deadline', to: 'true', all: true},
  {name: 'stale replan bound', from: 'replans < 8', to: 'true'},
  {name: 'unavailable input accounting', from: 'case .unavailable:\n        continue', to: 'case .unavailable:\n        scrolls += 1\n        continue'},
  {name: 'stale input accounting', from: 'replans += 1', to: 'replans += 1\n        scrolls += 1'},
  {name: 'stale direction replan', from: 'rows = try observe()\n        continue recovery', to: 'rows = try observe()\n        continue'},
  {name: 'stable observation pair', from: 'if ids == previous { stable = true; break }', to: 'if previous == nil { stable = true; break }'},
  {name: 'unsettled page rejection', from: 'guard stable else {', to: 'if false {'},
  {name: 'no progress stop', from: '    // All supported targets were exhausted without exposing another row.\n    break', to: '    // Mutation: repeat unchanged scrolling.\n    continue recovery'},
];
let killed = 0;
const mutated = path.join(directory, 'SlackHistory.swift');
for (const mutation of mutations) {
  if (!source.includes(mutation.from)) throw new Error(`Mutation seam changed: ${mutation.name}`);
  await writeFile(mutated, mutation.all ? source.replaceAll(mutation.from, mutation.to) : source.replace(mutation.from, mutation.to));
  await compile(mutated);
  const result = await run([binary], {}, 5000);
  const caught = result.code !== 0;
  if (caught) killed += 1;
  console.log(`${caught ? 'caught' : 'SURVIVED'}: ${mutation.name}`);
}
console.log(JSON.stringify({mutations: mutations.length, killed, artifacts: directory}));
if (killed !== mutations.length) process.exitCode = 1;
