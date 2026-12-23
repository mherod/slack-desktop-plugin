import AppKit
import ApplicationServices
import Darwin

enum InteractionMode: String { case background, foreground }
let coveredWindowRecoveryOperations = [
  "channels", "dms", "channel", "search", "read-channel", "read-dm", "read-thread", "read-transcript",
]
func interactionArguments(_ input: [String]) throws -> (InteractionMode, [String]) {
  var arguments = input
  var mode = InteractionMode.background
  if let first = arguments.first, first.hasPrefix("--interaction=") {
    guard let selected = InteractionMode(rawValue: String(first.dropFirst("--interaction=".count)))
    else { throw Failure(description: "Use --interaction=background or --interaction=foreground") }
    mode = selected
    arguments.removeFirst()
    try require(
      arguments.first?.hasPrefix("--interaction") != true,
      "Specify --interaction only once, before the native command")
  }
  if mode == .foreground {
    try require(
      (coveredWindowRecoveryOperations + ["save-media", "switch-workspace"]).contains(
        arguments.first ?? ""),
      "Foreground interaction requires a navigation, reading, search or save command; inspect, read-media and permissions remain read-only"
    )
  }
  return (mode, arguments)
}

// MARK: - Held input
// No key is posted while the user holds a modifier or mouse button. Only the
// hardware tables are read: the session tables, and AppKit's pressed-button
// mask, also count input that other software posts, such as dictation or
// text-expansion tools. The helper's own keys go to one process and appear in
// neither table.
let heldModifiers: [(flag: CGEventFlags, name: String)] = [
  (.maskCommand, "Command"), (.maskControl, "Control"), (.maskAlternate, "Option"),
  (.maskShift, "Shift"),
]
func heldInput(
  flags: (CGEventSourceStateID) -> CGEventFlags = { CGEventSource.flagsState($0) },
  button: (CGEventSourceStateID, CGMouseButton) -> Bool = {
    CGEventSource.buttonState($0, button: $1)
  }
) -> [String] {
  let down = flags(.hidSystemState)
  return heldModifiers.filter { down.contains($0.flag) }.map { $0.name }
    + (UInt32(0)..<32).compactMap { index in
      guard let candidate = CGMouseButton(rawValue: index), button(.hidSystemState, candidate)
      else { return nil }
      return "mouse button \(index + 1)"
    }
}
/// Thrown before anything is posted, so the same input may be tried again.
struct HeldInputFailure: Error, CustomStringConvertible {
  let held: [String]
  let withheld: String
  var description: String {
    "Physical input held (\(held.joined(separator: ", "))); \(withheld) withheld"
  }
}
func requireNoHeldInput(_ withheld: String, held: [String] = heldInput()) throws {
  if !held.isEmpty { throw HeldInputFailure(held: held, withheld: withheld) }
}

// Foreground is a one-command capability. Failed commands are never replayed,
// and relinquished foreground ownership can never be reacquired.
final class ForegroundInteraction {
  let reason: String?
  init(reason: String? = nil) { self.reason = reason }
  private(set) var state = "not-started"
  private(set) var activationRequested = false
  private(set) var activationAccepted: Bool?
  private(set) var activated = false
  private(set) var foregroundBefore: pid_t?
  private(set) var pid: pid_t?
  private(set) var ownershipLost = false
  var ready: Bool { state == "activated" || state == "already-foreground" }
  var receipt: [String: Any] {
    var result: [String: Any] = [
      "mode": "foreground", "activationRequested": activationRequested, "activated": activated,
      "state": state, "method": "NSRunningApplication.activate", "focusRestoration": "none",
      "ownershipLost": ownershipLost,
    ]
    if let activationAccepted { result["activationAccepted"] = activationAccepted }
    if let foregroundBefore { result["foregroundBefore"] = foregroundBefore }
    if let pid { result["pid"] = pid }
    if let reason { result["reason"] = reason }
    return result
  }
  func start(
    pid: pid_t, originalForeground: pid_t, verify: () throws -> Void,
    foreground: () -> pid_t, interrupted: () -> Bool, heldInput: () -> [String],
    activate: () -> Bool, wait: () -> Void
  ) throws {
    try require(state == "not-started", "Foreground activation cannot be repeated")
    self.pid = pid
    foregroundBefore = originalForeground
    do {
      try require(!interrupted(), "Interrupted before foreground activation")
      try verify()
      try require(
        pid > 0 && originalForeground > 0 && foreground() == originalForeground,
        "Foreground application changed before activation; no activation requested")
      try requireNoHeldInput("foreground activation", held: heldInput())
      try require(!interrupted(), "Interrupted before foreground activation")
      try require(
        foreground() == originalForeground,
        "Foreground application changed before activation; no activation requested")
      if originalForeground == pid {
        state = "already-foreground"
      } else {
        activationRequested = true
        state = "activation-unconfirmed"
        activationAccepted = activate()
        activated = foreground() == pid
        try require(
          activationAccepted == true,
          "Slack foreground activation was not accepted; inspect state before retrying")
        for _ in 0..<20 {
          try require(!interrupted(), "Interrupted while awaiting foreground activation")
          let current = foreground()
          if current == pid {
            activated = true
            break
          }
          try require(
            current == originalForeground,
            "Foreground application changed during activation; no reactivation attempted")
          wait()
        }
        try require(activated, "Slack did not become foreground; no command input attempted")
        state = "activated"
      }
      try verify()
      try check(foreground: foreground(), interrupted: interrupted())
    } catch {
      state = "failed"
      throw error
    }
  }
  func check(foreground: pid_t, interrupted: Bool) throws {
    if interrupted || (ready && foreground != pid) { ownershipLost = true }
    try require(
      ready && !ownershipLost,
      "Foreground interaction interrupted or Slack lost foreground; no reactivation or further input"
    )
  }
}
func requireForegroundInput() throws {
  if let foregroundInteraction {
    try foregroundInteraction.check(
      foreground: NSWorkspace.shared.frontmostApplication?.processIdentifier ?? 0,
      interrupted: interrupted)
  }
}
func interactionAXAction(_ element: AXUIElement, _ action: CFString) throws -> AXError {
  try requireForegroundInput()
  AXWalkMemo.invalidate()
  return AXUIElementPerformAction(element, action)
}
func interactionAXValue(_ element: AXUIElement, _ name: CFString, _ value: CFTypeRef) throws
  -> AXError
{
  try requireForegroundInput()
  AXWalkMemo.invalidate()
  return AXUIElementSetAttributeValue(element, name, value)
}
func press(_ element: AXUIElement, inputDeadline: Date? = nil) throws {
  try require(
    (attr(element, kAXEnabledAttribute) as? Bool) == true
      && actions(element).contains(kAXPressAction),
    "Control is disabled or does not expose AXPress; input withheld")
  try requireGroupLookupBudget(inputDeadline)
  try require(
    try interactionAXAction(element, kAXPressAction as CFString) == .success,
    "Element did not accept AXPress; no coordinate fallback attempted")
}
func finalWindowInput<T>(
  _ expectedWindow: Int, currentWindow: () throws -> Int, noModal: () throws -> Void,
  verifyControl: () throws -> Void = {}, input: () throws -> T
) throws -> T {
  try verifyControl()
  try require(
    try currentWindow() == expectedWindow,
    "Slack window changed immediately before input; input withheld")
  try noModal()
  return try input()
}
func ownedSurfaceMatches(_ observed: [AXUIElement], _ owned: AXUIElement?) -> Bool {
  guard let owned else { return observed.isEmpty }
  return observed.count == 1 && CFEqual(observed[0], owned)
}
func requireSaveMediaInputBudget(_ deadline: Date, now: Date = Date()) throws {
  try require(now < deadline, "Save-media preparation exceeded its deadline; input withheld")
}
func settle(_ interval: TimeInterval = 0.4) {
  axPause(until: Date().addingTimeInterval(interval))
}
func sampleDesktop(_ stage: String) throws {
  try require(!interrupted, "Interrupted; inspect state before resuming")
  let foreground = NSWorkspace.shared.frontmostApplication?.processIdentifier ?? 0
  let cursor = CGEvent(source: nil)?.location ?? .zero
  desktopSamples.append([
    "stage": stage, "foregroundPid": foreground, "cursor": [cursor.x, cursor.y],
  ])
  if let foregroundInteraction, foregroundInteraction.ready || foregroundInteraction.ownershipLost {
    try foregroundInteraction.check(foreground: foreground, interrupted: interrupted)
    return
  }
  try require(
    initialForeground == slackPid || foreground != slackPid,
    "Slack became foreground; stopped without further input")
  // A long command can outlast the window layout it started with.
  if let target = coveredWindowTarget, Date().timeIntervalSince(lastCoveredWindowCheck) > 0.3 {
    try revealCoveredWindow(target.window, target.pid, atStart: false)
  }
}

// MARK: - Covered-window reveal
// Slack stops reporting accessibility changes while other windows cover its
// window completely: presses and focus are accepted, but focus, selection and
// after-state reads stay stale, so background input looks ignored. Background
// mode therefore reorders a fully covered Slack window to sit directly behind
// the foreground window. Slack is never activated and the foreground window
// keeps both its position on top and keyboard focus.
let minimumVisibleSide: CGFloat = 8
/// No order behind the foreground window exposes Slack. Only the starting
/// check can establish that no command input has been sent.
struct ForegroundWindowCoversSlack: Error, CustomStringConvertible {
  let atStart: Bool
  var description: String { coveredByForegroundMessage(atStart: atStart) }
}

func recoverCoveredWindowAtLaunch(
  _ error: ForegroundWindowCoversSlack, operation: String, strictBackground: Bool
) -> Bool {
  error.atStart && !strictBackground && coveredWindowRecoveryOperations.contains(operation)
}

func coveredByForegroundMessage(atStart: Bool) -> String {
  "Slack's window is completely covered by the foreground window, so Slack has stopped reporting changes and background input cannot be verified. Leave any part of the Slack window visible, or use --interaction=foreground. "
    + (atStart
      ? "No input was sent"
      : "No further input was sent; inspect Slack before another request, because earlier input in this command may have taken effect")
}
var coveredWindowTarget: (window: AXUIElement, pid: pid_t)?
var lastCoveredWindowCheck = Date.distantPast
var coveredWindowRevealActive = false

/// The parts of `target` that `cover` leaves showing, as disjoint rectangles.
func rectRemainder(_ target: CGRect, minus cover: CGRect) -> [CGRect] {
  let hit = target.intersection(cover)
  guard !hit.isNull, hit.width > 0, hit.height > 0 else { return [target] }
  var parts: [CGRect] = []
  if hit.minY > target.minY {
    parts.append(
      CGRect(x: target.minX, y: target.minY, width: target.width, height: hit.minY - target.minY))
  }
  if hit.maxY < target.maxY {
    parts.append(
      CGRect(x: target.minX, y: hit.maxY, width: target.width, height: target.maxY - hit.maxY))
  }
  if hit.minX > target.minX {
    parts.append(
      CGRect(x: target.minX, y: hit.minY, width: hit.minX - target.minX, height: hit.height))
  }
  if hit.maxX < target.maxX {
    parts.append(CGRect(x: hit.maxX, y: hit.minY, width: target.maxX - hit.maxX, height: hit.height))
  }
  return parts
}
/// True when no usable-screen part of `target` at least 8 points on each side
/// shows past the windows above it. `usable` excludes the menu bar and Dock.
func windowFullyCovered(_ target: CGRect, usable: [CGRect], above: [CGRect]) -> Bool {
  var visible = usable.map { target.intersection($0) }.filter {
    !$0.isNull && $0.width > 0 && $0.height > 0
  }
  for cover in above {
    visible = visible.flatMap { rectRemainder($0, minus: cover) }
    if visible.isEmpty { return true }
  }
  return !visible.contains { $0.width >= minimumVisibleSide && $0.height >= minimumVisibleSide }
}
struct WindowStack {
  let target: CGRect
  let above: [(pid: pid_t, bounds: CGRect)]
}
/// Slack's window and the opaque ordinary windows in front of it, or nil when
/// the window is not on the current screen (minimized, hidden or another Space).
func windowStack(_ window: AXUIElement, _ pid: pid_t) -> WindowStack? {
  guard let rect = try? geometry(window) else { return nil }
  let rows =
    CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
    as? [[String: Any]] ?? []
  var above: [(pid: pid_t, bounds: CGRect)] = []
  for row in rows {
    guard (row[kCGWindowLayer as String] as? Int) == 0,
      let owner = row[kCGWindowOwnerPID as String] as? Int32,
      let raw = row[kCGWindowBounds as String] as? [String: Any],
      let bounds = CGRect(dictionaryRepresentation: raw as CFDictionary)
    else { continue }
    if owner == pid && bounds == rect { return WindowStack(target: rect, above: above) }
    if (row[kCGWindowAlpha as String] as? Double ?? 1) >= 0.99 {
      above.append((pid: owner, bounds: bounds))
    }
  }
  return nil
}
/// Screen areas outside the menu bar and Dock, in window-list coordinates.
func usableScreenAreas() -> [CGRect] {
  guard let primary = NSScreen.screens.first else { return [] }
  return NSScreen.screens.map {
    let frame = $0.visibleFrame
    return CGRect(
      x: frame.minX, y: primary.frame.maxY - frame.maxY, width: frame.width, height: frame.height)
  }
}
/// Only a foreground window that itself covers Slack stops the command. Every
/// other doubt (unreadable geometry, a reorder that cannot be confirmed) is
/// recorded once in `recovery` and the command carries on as it did before.
func revealCoveredWindow(_ window: AXUIElement, _ pid: pid_t, atStart: Bool) throws {
  guard foregroundInteraction == nil, !coveredWindowRevealActive else { return }
  coveredWindowRevealActive = true
  defer {
    coveredWindowRevealActive = false
    lastCoveredWindowCheck = Date()
  }
  let front = NSWorkspace.shared.frontmostApplication?.processIdentifier ?? 0
  let usable = usableScreenAreas()
  guard front != pid, !usable.isEmpty, let stack = windowStack(window, pid),
    windowFullyCovered(stack.target, usable: usable, above: stack.above.map(\.bounds))
  else { return }
  func unresolved(_ reason: String) {
    let note =
      "Slack's window is fully covered and \(reason), so the window order was left as it is; Slack may report an earlier state until part of its window shows"
    if !recoverySteps.contains(note) { recoverySteps.append(note) }
  }
  var frontWindow: AXUIElement?
  if front > 0 {
    let frontApp = AXUIElementCreateApplication(front)
    AXUIElementSetMessagingTimeout(frontApp, 1)
    for name in [kAXFocusedWindowAttribute, kAXMainWindowAttribute] where frontWindow == nil {
      var raw: CFTypeRef?
      if AXUIElementCopyAttributeValue(frontApp, name as CFString, &raw) == .success, let raw,
        CFGetTypeID(raw) == AXUIElementGetTypeID()
      {
        frontWindow = (raw as! AXUIElement)
      }
    }
  }
  let frontBounds = frontWindow.flatMap { try? geometry($0) }
  if let frontBounds {
    if windowFullyCovered(stack.target, usable: usable, above: [frontBounds]) {
      throw ForegroundWindowCoversSlack(atStart: atStart)
    }
  } else if stack.above.contains(where: { $0.pid == front && $0.bounds.intersects(stack.target) }) {
    // Without a handle on the foreground window it could not be put back on top.
    return unresolved("the foreground window could not be identified to keep it on top")
  }
  try sampleDesktop("before-window-reorder")
  AXWalkMemo.invalidate()
  guard AXUIElementPerformAction(window, kAXRaiseAction as CFString) == .success else {
    return unresolved("it did not accept a reorder")
  }
  if let frontWindow { _ = AXUIElementPerformAction(frontWindow, kAXRaiseAction as CFString) }
  let deadline = Date().addingTimeInterval(1.5)
  var revealed = false
  var raisedAgain = 0
  repeat {
    axPause(until: Date().addingTimeInterval(0.05))
    guard let after = windowStack(window, pid) else { continue }
    if let frontWindow, let frontBounds, frontBounds.intersects(after.target),
      !after.above.contains(where: { $0.pid == front }), raisedAgain < 3
    {
      // The foreground window must end above Slack wherever the two overlap.
      raisedAgain += 1
      _ = AXUIElementPerformAction(frontWindow, kAXRaiseAction as CFString)
      continue
    }
    revealed = !windowFullyCovered(after.target, usable: usable, above: after.above.map(\.bounds))
  } while !revealed && Date() < deadline
  guard revealed else {
    return unresolved("it still shows no part after being moved behind the foreground window")
  }
  recoverySteps.append(
    "Slack's window was fully covered, so it was moved directly behind the foreground window without activating it"
  )
  // Slack resumes reporting once part of its window shows.
  settle(0.8)
  AXWalkMemo.invalidate()
  try sampleDesktop("after-window-reorder")
}
/// Pins Slack's on-screen window for the covered-window check. `inspectOnly`
/// leaves the window order alone and reports the covered state instead, so
/// `inspect` stays free of desktop changes.
func beginCoveredWindowWatch(_ app: AXUIElement, _ pid: pid_t, inspectOnly: Bool) throws {
  guard foregroundInteraction == nil,
    NSWorkspace.shared.frontmostApplication?.processIdentifier != pid
  else { return }
  let windows = (attr(app, kAXWindowsAttribute) as? [AXUIElement] ?? []).filter {
    string($0, kAXSubroleAttribute) == (kAXStandardWindowSubrole as String)
      && windowStack($0, pid) != nil
  }
  guard windows.count == 1 else { return }
  if inspectOnly {
    if let stack = windowStack(windows[0], pid),
      windowFullyCovered(
        stack.target, usable: usableScreenAreas(), above: stack.above.map(\.bounds))
    {
      recoverySteps.append(
        "Slack's window is fully covered by other windows, so Slack has stopped reporting changes and this capture may show an earlier state. inspect leaves the window order alone; a read, search or navigation command moves Slack directly behind the foreground window"
      )
    }
    return
  }
  coveredWindowTarget = (window: windows[0], pid: pid)
  try revealCoveredWindow(windows[0], pid, atStart: true)
}
func backgroundKey(
  _ code: UInt16, _ character: String, _ root: AXUIElement, _ window: AXUIElement, _ id: Int,
  _ pid: pid_t, expectedSuggestion: AXUIElement? = nil, inputDeadline: Date? = nil,
  waitForCompletion: Bool = true
) throws {
  try sampleDesktop("before-key-\(code)")
  try require(try windowId(window, pid) == id, "Slack window changed; input withheld")
  try requireNoModal(window)
  try requireQueryFocus(root)
  try require(
    CGPreflightPostEventAccess(),
    "Post-event access unavailable in this execution context; input withheld. Run read-only permissions through the runner's approved execution context before considering macOS setup; do not replay input automatically"
  )
  try requireNoHeldInput("input")
  if code == 36 {
    let selected = try pickerSuggestions(root).filter {
      (attr($0.element, kAXSelectedAttribute) as? Bool) == true
    }
    try require(
      expectedSuggestion != nil && selected.count == 1
        && CFEqual(selected[0].element, expectedSuggestion!),
      "Selection changed immediately before Return; submission withheld")
  }
  func event(_ type: NSEvent.EventType) -> CGEvent? {
    NSEvent.keyEvent(
      with: type, location: .zero, modifierFlags: [],
      timestamp: ProcessInfo.processInfo.systemUptime,
      windowNumber: id, context: nil, characters: character, charactersIgnoringModifiers: character,
      isARepeat: false, keyCode: code)?.cgEvent
  }
  guard let down = event(.keyDown), let emergencyUp = event(.keyUp) else {
    throw Failure(description: "Cannot construct key event")
  }
  do {
    // Slow AX preflights must not allow new input after a lookup expires.
    // Once key-down posts, key-up remains mandatory even past the deadline.
    try requireGroupLookupBudget(inputDeadline)
    try requireForegroundInput()
    defer { (event(.keyUp) ?? emergencyUp).postToPid(pid) }
    down.postToPid(pid)
    axPause(until: Date().addingTimeInterval(0.04))
  }
  if waitForCompletion { settle() }
  try sampleDesktop("after-key-\(code)")
}
func withDMQueryClipboard<T>(
  _ query: String, board: NSPasteboard = .general,
  _ body: (_ checkOwnership: () throws -> Void) throws -> T
) throws -> T {
  if #available(macOS 15.4, *), board.name == .general {
    try require(
      board.accessBehavior == .alwaysAllow, "Silent clipboard access unavailable; no clipboard read"
    )
  }
  let originalCount = board.changeCount
  guard let items = board.pasteboardItems else {
    throw Failure(description: "Clipboard items unavailable; unchanged")
  }
  var saved: [NSPasteboardItem] = []
  var bytes = 0
  for item in items {
    try require(saved.count < 64, "Clipboard exceeds preservation bound; unchanged")
    let copy = NSPasteboardItem()
    for type in item.types {
      guard let data = item.data(forType: type) else {
        throw Failure(description: "Clipboard representation unavailable; unchanged")
      }
      bytes += data.count
      try require(
        bytes <= 16 * 1024 * 1024 && copy.setData(data, forType: type),
        "Clipboard exceeds preservation bound; unchanged")
    }
    saved.append(copy)
  }
  try require(
    board.changeCount == originalCount, "Clipboard changed during preservation; paste withheld")
  let tagType = NSPasteboard.PasteboardType("org.slack-desktop.query-lease")
  let tag = UUID().uuidString
  let payload = NSPasteboardItem()
  try require(
    payload.setString(query, forType: .string) && payload.setString(tag, forType: tagType),
    "Query clipboard payload unavailable")
  let clearedCount = board.prepareForNewContents(with: [.currentHostOnly])
  var ownedCount = clearedCount
  defer {
    let ownsPayload = board.string(forType: tagType) == tag
    let ownsEmpty = ownedCount == clearedCount && board.pasteboardItems?.isEmpty == true
    if (ownsPayload || ownsEmpty) && board.changeCount == ownedCount {
      let restoreCount = board.prepareForNewContents(with: [.currentHostOnly])
      if board.changeCount == restoreCount && (saved.isEmpty || board.writeObjects(saved)) {
        let verificationCount = board.changeCount
        let restored = board.pasteboardItems ?? []
        let equal =
          restored.count == saved.count
          && zip(restored, saved).allSatisfy { left, right in
            left.types == right.types
              && left.types.allSatisfy { left.data(forType: $0) == right.data(forType: $0) }
          }
        clipboardRestoration =
          equal && board.changeCount == verificationCount
          ? "restored" : "changed-during-restoration"
      } else {
        clipboardRestoration = "restoration-failed-or-contended"
      }
    } else {
      clipboardRestoration = "newer-copy-preserved"
    }
    recoverySteps.append("Temporary query clipboard: \(clipboardRestoration!)")
  }
  try require(board.changeCount == clearedCount, "Clipboard changed after claim; paste withheld")
  try require(board.writeObjects([payload]), "Clipboard query write failed")
  ownedCount = board.changeCount
  func checkOwnership() throws {
    try require(
      board.string(forType: tagType) == tag && board.changeCount == ownedCount,
      "Clipboard changed before paste; paste withheld")
  }
  try checkOwnership()
  return try body(checkOwnership)
}
