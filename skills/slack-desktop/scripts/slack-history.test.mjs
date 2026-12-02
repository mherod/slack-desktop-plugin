import { expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Exercise the actual UI-independent policy quickly, including errors that
// must stop recovery before the runtime can post another Accessibility action.
const assertions = String.raw`
import Foundation
var checks = 0
func check(_ condition: Bool, _ message: String) {
  if !condition { fatalError(message) }
  checks += 1
}
func rows(_ values: [Int]) -> [HistoryRow<Int>] {
  values.map { HistoryRow(element: $0, timestamp: String(format: "1700000000.%06d", $0)) }
}
func ts(_ value: Int) -> String { rows([value])[0].timestamp }
var clock = Date(timeIntervalSince1970: 0)
var current = rows([4,5,6])
var inputs: [(String,Int)] = []
var reads = 0
func observe() -> [HistoryRow<Int>] { reads += 1; return current }
func wait() { clock = clock.addingTimeInterval(0.1) }
func reset(_ values: [Int]) { clock = Date(timeIntervalSince1970: 0); current = rows(values); inputs = []; reads = 0 }
check(historyScrollDirection([],ts(1)) == nil && historyScrollDirection([ts(3),ts(2)],ts(1)) == nil && historyScrollDirection([ts(2),ts(2)],ts(1)) == nil, "direction is unavailable for empty or ambiguous rows")

let present = try recoverHistoryBoundary(ts(5), deadline: clock.addingTimeInterval(10), now: {clock}, read: observe, scroll: {_,_,_ in fatalError("exposed cursor must not scroll")}, wait: wait)
check(present.scrolls == 0 && reads == 1, "an already exposed cursor remains a no-op")

reset([4,5,6])
let older = try recoverHistoryBoundary(ts(2), deadline: clock.addingTimeInterval(10), now: {clock}, read: observe, scroll: {_,way,attempt in
  inputs.append((way,attempt)); current = rows([1,2,3,4]); return .posted
}, wait: wait)
check(older.rows.map { $0.element } == [1,2,3,4] && older.scrolls == 1, "older cursor recovered")
check(inputs.count == 1 && inputs[0].0 == "older" && inputs[0].1 == 0 && reads == 3, "one action followed by two matching observations")

reset([1,2,3])
let overshoot = try recoverHistoryBoundary(ts(5), deadline: clock.addingTimeInterval(10), now: {clock}, read: observe, scroll: {_,way,attempt in
  inputs.append((way,attempt)); current = rows(inputs.count == 1 ? [6,7,8] : [3,4,5,6]); return .posted
}, wait: wait)
check(overshoot.scrolls == 2 && overshoot.rows.contains { $0.timestamp == ts(5) }, "overshoot restores the exact boundary")
check(inputs.map { $0.0 } == ["newer","older"], "overshoot changes direction only from fresh rows")

reset([5,6])
let replanned = try recoverHistoryBoundary(ts(3), deadline: clock.addingTimeInterval(10), now: {clock}, read: observe, scroll: {_,way,attempt in
  inputs.append((way,attempt)); if inputs.count == 1 {current = rows([1,2]); return .stale}
  current = rows([2,3,4]); return .posted
}, wait: wait)
check(replanned.scrolls == 1 && inputs.map { $0.0 } == ["older","newer"], "changed rows replan without counting or replaying stale input")

reset([1,3])
let absent = try recoverHistoryBoundary(ts(2), deadline: clock.addingTimeInterval(10), now: {clock}, read: observe, scroll: {_,_,_ in fatalError("an interior gap cannot choose a scroll")}, wait: wait)
check(absent.scrolls == 0 && !absent.rows.contains { $0.timestamp == ts(2) }, "an interior gap stays unverified")

reset([4,5])
let still = try recoverHistoryBoundary(ts(2), deadline: clock.addingTimeInterval(10), now: {clock}, read: observe, scroll: {_,way,attempt in inputs.append((way,attempt)); return .posted}, wait: wait)
check(still.scrolls == 3 && inputs.map { $0.1 } == [0,1,2], "a stationary row tries only the three supported owned targets")
check(still.rows.map { $0.element } == [4,5] && reads == 7, "no progress never claims the missing boundary")

reset([4,5])
let unavailable = try recoverHistoryBoundary(ts(2), deadline: clock.addingTimeInterval(10), now: {clock}, read: observe, scroll: {_,way,attempt in inputs.append((way,attempt)); return .unavailable}, wait: wait)
check(unavailable.scrolls == 0 && inputs.count == 3 && reads == 1, "unavailable targets do not become posted input")

reset([4,5])
let stale = try recoverHistoryBoundary(ts(2), deadline: clock.addingTimeInterval(10), now: {clock}, read: observe, scroll: {_,way,attempt in inputs.append((way,attempt)); return .stale}, wait: wait)
check(stale.scrolls == 0 && inputs.count == 8 && reads == 9, "continuous pre-input changes have a finite replan bound")

reset([4,5])
let expired = try recoverHistoryBoundary(ts(2), deadline: clock, now: {clock}, read: observe, scroll: {_,_,_ in fatalError("expired recovery must not scroll")}, wait: wait)
check(expired.scrolls == 0 && reads == 1, "an expired deadline prevents input")

reset([4,5])
let limited = try recoverHistoryBoundary(ts(2), deadline: clock.addingTimeInterval(10), maxScrolls: 1, now: {clock}, read: observe, scroll: {_,way,attempt in inputs.append((way,attempt)); current = rows([3,4]); return .posted}, wait: wait)
check(limited.scrolls == 1 && inputs.count == 1 && !limited.rows.contains { $0.timestamp == ts(2) }, "the scroll budget cannot be exceeded or called successful recovery")

reset([4,5])
do {
  _ = try recoverHistoryBoundary(ts(2), deadline: clock.addingTimeInterval(10), now: {clock}, read: { () throws -> [HistoryRow<Int>] in throw HistoryRecoveryFailure(description: "destination changed") }, scroll: {_,_,_ in fatalError("changed destination must not scroll")}, wait: wait)
  fatalError("destination failure must propagate")
} catch {check(String(describing:error) == "destination changed", "destination guards are not retried")}

reset([4,5])
do {
  _ = try recoverHistoryBoundary(ts(2), deadline: clock.addingTimeInterval(10), now: {clock}, read: {
    if inputs.count > 0 {throw HistoryRecoveryFailure(description: "thread closed")}; return observe()
  }, scroll: {_,way,attempt in inputs.append((way,attempt)); return .posted}, wait: wait)
  fatalError("closed thread must propagate")
} catch {check(inputs.count == 1 && String(describing:error) == "thread closed", "post-input identity failure prevents any further input")}

for values in [[], [5,4], [4,4]] {
  reset(values)
  do {
    _ = try recoverHistoryBoundary(ts(2), deadline: clock.addingTimeInterval(10), now: {clock}, read: observe, scroll: {_,_,_ in fatalError("invalid inventory must not scroll")}, wait: wait)
    fatalError("invalid inventory must fail")
  } catch {check(String(describing:error).contains("unavailable or ambiguous"), "empty, unordered and duplicate inventories fail")}
}
for invalid in ["", "1700000000.1", "1700000000.000002\n"] {
  reset([4,5])
  do {
    _ = try recoverHistoryBoundary(invalid, deadline: clock.addingTimeInterval(10), now: {clock}, read: observe, scroll: {_,_,_ in fatalError("invalid boundary must not scroll")}, wait: wait)
    fatalError("invalid boundary must fail")
  } catch {check(reads == 0, "invalid boundaries fail before reading or scrolling")}
}
reset([4,5])
do {
  _ = try recoverHistoryBoundary(ts(2), deadline: clock.addingTimeInterval(10), now: {clock}, read: { [HistoryRow(element: 1, timestamp: "invalid")] }, scroll: {_,_,_ in fatalError("invalid timestamp must not scroll")}, wait: wait)
  fatalError("invalid row timestamp must fail")
} catch {check(String(describing:error).contains("unavailable or ambiguous"), "row timestamps are independently validated")}
for invalid in [-1,21] {
  reset([4,5])
  do {
    _ = try recoverHistoryBoundary(ts(2), deadline: clock.addingTimeInterval(10), maxScrolls: invalid, now: {clock}, read: observe, scroll: {_,_,_ in fatalError("invalid bound must not scroll")}, wait: wait)
    fatalError("invalid bound must fail")
  } catch {check(reads == 0, "invalid bounds fail before reading or scrolling")}
}

reset([4,5])
do {
  _ = try recoverHistoryBoundary(ts(2), deadline: clock.addingTimeInterval(0.25), now: {clock}, read: {
    reads += 1
    return inputs.isEmpty ? current : rows(reads % 2 == 0 ? [1,2,3] : [2,3,4])
  }, scroll: {_,way,attempt in inputs.append((way,attempt)); return .posted}, wait: wait)
  fatalError("one sighting of a boundary must not count as stable")
} catch {check(inputs.count == 1 && String(describing:error).contains("did not settle"), "unstable post-scroll rows stop without more input")}
reset([4,5])
let pageURL = "https://app.slack.com/client/TEXAMPLE/DEXAMPLE"
func page(_ value: Int, _ captured: String, _ observed: String, _ url: String? = nil) -> HistoryPageCapture<Int> {
  HistoryPageCapture(content: value, capturedTitle: captured, capturedURL: pageURL,
    observedTitle: observed, observedURL: url ?? pageURL)
}
let stablePage = try stableHistoryCapture(pageURL, deadline: clock.addingTimeInterval(10), now: {clock}, capture: {
  reads += 1
  return reads == 1 ? page(1, "Example - 2 new items", "Example - 3 new items") : page(2, "Example - 3 new items", "Example - 3 new items")
}, pause: wait)
check(stablePage.captures == 2 && stablePage.page.content == 2 && reads == 2, "a drifting title recaptures the whole page without replaying pagination")
check(stablePage.page.capturedTitle == stablePage.page.observedTitle, "accepted capture keeps exact title equality")

reset([4,5])
let unchangedPage = try stableHistoryCapture(pageURL, deadline: clock.addingTimeInterval(10), now: {clock}, capture: {
  reads += 1; return page(3, "Example", "Example")
}, pause: {fatalError("a stable capture must not wait")})
check(unchangedPage.captures == 1 && reads == 1, "a stable page needs only one capture")

reset([4,5])
do {
  _ = try stableHistoryCapture(pageURL, deadline: clock.addingTimeInterval(10), now: {clock}, capture: {
    reads += 1; return page(1, "Before", "After")
  }, pause: wait)
  fatalError("persistent title drift must stop")
} catch {check(reads == 2 && String(describing:error).contains("did not settle"), "capture retries have a two-capture bound")}

reset([4,5])
do {
  _ = try stableHistoryCapture(pageURL, deadline: clock.addingTimeInterval(10), now: {clock}, capture: {
    reads += 1; return page(1, "Example", "Example", "https://app.slack.com/client/TEXAMPLE/DOTHER")
  }, pause: {fatalError("changed destination must not retry")})
  fatalError("changed destination must stop")
} catch {check(reads == 1 && String(describing:error).contains("destination changed"), "URL drift is never retried")}

reset([4,5])
do {
  _ = try stableHistoryCapture(pageURL, deadline: clock.addingTimeInterval(10), now: {clock}, capture: {
    reads += 1
    return HistoryPageCapture(content: 1, capturedTitle: "Example", capturedURL: "https://app.slack.com/client/TOTHER/DEXAMPLE",
      observedTitle: "Example", observedURL: pageURL)
  }, pause: {fatalError("a foreign capture must not retry")})
  fatalError("foreign captured URL must stop")
} catch {check(reads == 1 && String(describing:error).contains("destination changed"), "the captured URL must independently match")}

reset([4,5])
do {
  _ = try stableHistoryCapture(pageURL, deadline: clock.addingTimeInterval(10), now: {clock}, capture: {
    reads += 1; return page(1, "Before", "After")
  }, pause: {throw HistoryRecoveryFailure(description: "foreground changed")})
  fatalError("pause guard must propagate")
} catch {check(reads == 1 && String(describing:error) == "foreground changed", "a guard failure before recapture prevents the second read")}

reset([4,5])
do {
  _ = try stableHistoryCapture(pageURL, deadline: clock.addingTimeInterval(10), now: {clock}, capture: {
    reads += 1
    if reads == 2 {throw HistoryRecoveryFailure(description: "rows changed")}
    return page(1, "Before", "After")
  }, pause: wait)
  fatalError("recapture scope guard must propagate")
} catch {check(reads == 2 && String(describing:error) == "rows changed", "second capture revalidates the page instead of merging observations")}

reset([4,5])
do {
  _ = try stableHistoryCapture(pageURL, deadline: clock, now: {clock}, capture: {
    reads += 1; return page(1, "Example", "Example")
  }, pause: wait)
  fatalError("expired capture must stop")
} catch {check(reads == 0, "deadline prevents a new capture")}

reset([4,5])
do {
  _ = try stableHistoryCapture(pageURL, deadline: clock.addingTimeInterval(0.1), now: {clock}, capture: {
    reads += 1; clock = clock.addingTimeInterval(0.2); return page(1, "Example", "Example")
  }, pause: wait)
  fatalError("late capture must stop")
} catch {check(reads == 1, "capture completion must still meet its deadline")}

reset([4,5])
do {
  _ = try stableHistoryCapture(pageURL, deadline: clock.addingTimeInterval(10), now: {clock}, capture: { () throws -> HistoryPageCapture<Int> in
    reads += 1; throw HistoryRecoveryFailure(description: "thread replaced")
  }, pause: {fatalError("scope failure must not retry")})
  fatalError("scope error must propagate")
} catch {check(reads == 1 && String(describing:error) == "thread replaced", "capture scope errors propagate unchanged")}

reset([4,5])
do {
  _ = try stableHistoryCapture(pageURL, deadline: clock.addingTimeInterval(10), now: {clock}, capture: {
    reads += 1; return page(1, "", "")
  }, pause: wait)
  fatalError("empty titles must not verify")
} catch {check(reads == 1, "missing identity stops before recapture")}
print("Passed \(checks) history recovery checks")
`;

async function run(command, timeout) {
  const child = Bun.spawn(command, { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  const output = new Response(child.stdout).text();
  const errors = new Response(child.stderr).text();
  const timer = setTimeout(() => child.kill('SIGKILL'), timeout);
  try {
    const [code, stdout, stderr] = await Promise.all([child.exited, output, errors]);
    expect({ code, stderr }).toEqual({ code: 0, stderr: '' });
    return stdout;
  } finally {
    clearTimeout(timer);
  }
}

(process.platform === 'darwin' ? test : test.skip)(
  'history recovery preserves identity failures, stable boundaries and input budgets',
  async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'slack-history-test-'));
    try {
      const main = path.join(directory, 'main.swift');
      const binary = path.join(directory, 'checks');
      await writeFile(main, assertions);
      await run([
        '/usr/bin/xcrun', 'swiftc', '-swift-version', '5',
        '-module-cache-path', path.join(directory, 'modules'),
        fileURLToPath(new URL('native/SlackHistory.swift', import.meta.url)), main, '-o', binary,
      ], 120000);
      expect(await run([binary], 10000)).toBe('Passed 38 history recovery checks\n');
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
  150000
);
