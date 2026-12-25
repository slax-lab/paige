// Drives the real macOS app through the accessibility interface. It does not move the mouse and does not take the focus.
// Usage: macos <pid> tree | press <text> | type <field number> <text> | wait <text> | window <file.png>
// The calling program needs the permissions "Accessibility" and "Screen Recording".
import AppKit
import ApplicationServices

let arguments = CommandLine.arguments
guard arguments.count >= 3, let pid = pid_t(arguments[1]) else {
  print("usage: macos <pid> tree | press <text> | type <field number> <text> | wait <text> | window <file.png>")
  exit(2)
}
let app = AXUIElementCreateApplication(pid)
// WebKit builds its accessibility tree only for a client that asks for it.
AXUIElementSetAttributeValue(app, "AXEnhancedUserInterface" as CFString, kCFBooleanTrue)

func value<T>(_ element: AXUIElement, _ name: String) -> T? {
  var result: CFTypeRef?
  AXUIElementCopyAttributeValue(element, name as CFString, &result)
  return result as? T
}

func text(_ element: AXUIElement) -> String {
  [kAXTitleAttribute, kAXDescriptionAttribute, kAXValueAttribute]
    .compactMap { value(element, $0) as String? }.filter { !$0.isEmpty }.joined(separator: " | ")
}

func walk(_ element: AXUIElement, _ depth: Int = 0, _ visit: (AXUIElement, String, Int) -> Bool) -> Bool {
  if depth > 60 { return false }
  let role: String = value(element, kAXRoleAttribute) ?? ""
  if visit(element, role, depth) { return true }
  for child in (value(element, kAXChildrenAttribute) as [AXUIElement]?) ?? [] where walk(child, depth + 1, visit) { return true }
  return false
}

func windows() -> [AXUIElement] { value(app, kAXWindowsAttribute) ?? [] }

func find(_ match: (AXUIElement, String) -> Bool) -> AXUIElement? {
  var found: AXUIElement?
  for window in windows() where walk(window, 0, { element, role, _ in
    if match(element, role) { found = element }
    return found != nil
  }) { break }
  return found
}

/// Tries for 20 seconds. The app needs time to start and to load.
func waitFor(_ what: String, _ match: (AXUIElement, String) -> Bool) -> AXUIElement {
  for _ in 0..<100 {
    if let element = find(match) { return element }
    usleep(200_000)
  }
  print("not found: \(what)")
  exit(1)
}

switch arguments[2] {
case "tree":
  for window in windows() {
    _ = walk(window) { element, role, depth in
      print(String(repeating: " ", count: depth) + role, text(element))
      return false
    }
  }
case "press":
  let button = waitFor(arguments[3]) { element, role in
    ["AXButton", "AXLink", "AXMenuItem", "AXRadioButton", "AXCheckBox"].contains(role) && text(element).contains(arguments[3])
  }
  exit(AXUIElementPerformAction(button, kAXPressAction as CFString) == .success ? 0 : 1)
case "type":
  var number = Int(arguments[3])!
  let field = waitFor("field \(number)") { _, role in
    if role == "AXTextField" || role == "AXTextArea" { number -= 1 }
    return number < 0
  }
  AXUIElementSetAttributeValue(field, kAXFocusedAttribute as CFString, kCFBooleanTrue)
  exit(AXUIElementSetAttributeValue(field, kAXValueAttribute as CFString, arguments[4] as CFString) == .success ? 0 : 1)
case "wait":
  _ = waitFor(arguments[3]) { element, _ in text(element).contains(arguments[3]) }
case "window":
  let list = CGWindowListCopyWindowInfo([.optionAll], kCGNullWindowID) as? [[String: Any]] ?? []
  let own = list.first { ($0[kCGWindowOwnerPID as String] as? pid_t) == pid && ($0[kCGWindowLayer as String] as? Int) == 0
    && (($0[kCGWindowBounds as String] as? [String: Double])?["Height"] ?? 0) > 200 }
  guard let id = own?[kCGWindowNumber as String] as? Int else { print("no window"); exit(1) }
  let capture = Process()
  capture.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
  capture.arguments = ["-x", "-o", "-l\(id)", arguments[3]]
  try capture.run()
  capture.waitUntilExit()
  print("visible", own?[kCGWindowIsOnscreen as String] ?? false)
default: exit(2)
}
