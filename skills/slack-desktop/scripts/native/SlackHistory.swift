import Foundation

struct HistoryPageCapture<Content> {
  let content: Content
  let capturedTitle: String
  let capturedURL: String
  let observedTitle: String
  let observedURL: String
}
struct StableHistoryCapture<Content> {
  let page: HistoryPageCapture<Content>
  let captures: Int
}
// The caller verifies the same destination and row inventory on every capture.
// Only the read is repeated: no navigation or scrolling belongs in this closure.
func stableHistoryCapture<Content>(
  _ expectedURL: String, deadline: Date, now: () -> Date = { Date() },
  capture: () throws -> HistoryPageCapture<Content>, pause: () throws -> Void
) throws -> StableHistoryCapture<Content> {
  for attempt in 1...2 {
    guard now() < deadline else {
      throw HistoryRecoveryFailure(description: "History capture deadline reached")
    }
    let page = try capture()
    guard now() < deadline else {
      throw HistoryRecoveryFailure(description: "History capture deadline reached")
    }
    guard !expectedURL.isEmpty, page.capturedURL == expectedURL,
      page.observedURL == expectedURL
    else {
      throw HistoryRecoveryFailure(description: "History capture destination changed")
    }
    guard !page.capturedTitle.isEmpty, !page.observedTitle.isEmpty else {
      throw HistoryRecoveryFailure(description: "History capture identity is unavailable")
    }
    if page.capturedTitle == page.observedTitle {
      return StableHistoryCapture(page: page, captures: attempt)
    }
    if attempt < 2 { try pause() }
  }
  throw HistoryRecoveryFailure(description: "History capture title did not settle")
}

struct HistoryRow<Element> {
  let element: Element
  let timestamp: String
}
enum HistoryScrollResult { case posted, stale, unavailable }
struct HistoryRecovery<Element> {
  let rows: [HistoryRow<Element>]
  let scrolls: Int
}
struct HistoryRecoveryFailure: Error, CustomStringConvertible {
  let description: String
}

func historyScrollDirection(_ exposed: [String], _ target: String) -> String? {
  guard let oldest = exposed.first, let newest = exposed.last,
    exposed == exposed.sorted(), Set(exposed).count == exposed.count,
    !exposed.contains(target)
  else { return nil }
  if target < oldest { return "older" }
  if target > newest { return "newer" }
  return nil
}

// Reads must verify the same destination on every call. Input must revalidate
// the supplied rows and return .stale without input when they changed. This
// policy never treats an overshot or missing boundary as a verified page.
func recoverHistoryBoundary<Element>(
  _ boundary: String, deadline: Date, maxScrolls: Int = 20,
  now: () -> Date = { Date() }, read: () throws -> [HistoryRow<Element>],
  scroll: ([HistoryRow<Element>], String, Int) throws -> HistoryScrollResult,
  wait: () throws -> Void
) throws -> HistoryRecovery<Element> {
  func timestamp(_ value: String) -> Bool {
    value.range(of: #"^[0-9]{10}\.[0-9]{6}$"#, options: .regularExpression)
      == value.startIndex..<value.endIndex
  }
  guard timestamp(boundary), (0...20).contains(maxScrolls) else {
    throw HistoryRecoveryFailure(description: "History recovery boundary or scroll bound is invalid")
  }
  func observe() throws -> [HistoryRow<Element>] {
    let rows = try read()
    let ids = rows.map { $0.timestamp }
    guard !ids.isEmpty, ids.allSatisfy(timestamp), ids == ids.sorted(),
      Set(ids).count == ids.count
    else {
      throw HistoryRecoveryFailure(description: "History recovery rows are unavailable or ambiguous")
    }
    return rows
  }
  var rows = try observe()
  var scrolls = 0
  var replans = 0
  recovery: while scrolls < maxScrolls && replans < 8 && now() < deadline {
    let before = rows.map { $0.timestamp }
    guard let direction = historyScrollDirection(before, boundary) else { break }
    // Whole row, then its own edge, then the directly adjacent list item.
    for attempt in 0..<3 {
      guard scrolls < maxScrolls && now() < deadline else { break recovery }
      switch try scroll(rows, direction, attempt) {
      case .unavailable:
        continue
      case .stale:
        replans += 1
        try wait()
        rows = try observe()
        continue recovery
      case .posted:
        scrolls += 1
        replans = 0
      }
      let settling = min(deadline, now().addingTimeInterval(3))
      var previous: [String]?
      var stable = false
      repeat {
        try wait()
        rows = try observe()
        let ids = rows.map { $0.timestamp }
        if ids == previous { stable = true; break }
        previous = ids
      } while now() < settling
      guard stable else {
        throw HistoryRecoveryFailure(description: "History recovery rows did not settle before the deadline")
      }
      if rows.map({ $0.timestamp }) != before { continue recovery }
    }
    // All supported targets were exhausted without exposing another row.
    break
  }
  return HistoryRecovery(rows: rows, scrolls: scrolls)
}
