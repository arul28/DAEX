// The Screen Control's rules, without Win32: the wire, the brake's
// detector and the gate. Each one matches its Swift twin line for line
// (ADECaptureHelperCore/ScreenControlBrakeDetector.swift and
// ADENotchHelperCore/ScreenControlProtocol.swift, ScreenControlGate.swift), and
// scripts/screen-control-native-fuzz.mjs runs the same checks against both builds.
#pragma once

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstdlib>
#include <functional>
#include <limits>
#include <map>
#include <mutex>
#include <optional>
#include <set>
#include <string>
#include <vector>

namespace screen_control {

/* ───────────────────────────── JSON ───────────────────────────── */

// The wire is one JSON object per line with bounded nesting (depth <= 4) for
// polyline points and stroke paths.
struct Json {
  enum class Kind { Null, Bool, Number, String, Array, Object } kind = Kind::Null;
  bool flag = false;
  double number = 0;
  std::string text;
  std::vector<Json> items;
  std::map<std::string, Json> object;
};
using JsonObject = std::map<std::string, Json>;

class JsonReader {
 public:
  explicit JsonReader(const std::string& source) : s_(source) {}

  std::optional<JsonObject> Object() {
    JsonObject out;
    if (!ReadObject(&out, 0)) return std::nullopt;
    return End(out);
  }

 private:
  static constexpr int kMaxDepth = 4;

  bool ReadObject(JsonObject* out, int depth) {
    if (depth > kMaxDepth) return false;
    if (!Eat('{')) return false;
    if (Eat('}')) return true;
    do {
      std::string key;
      Json value;
      if (!String(&key) || !Eat(':') || !Value(&value, depth + 1)) return false;
      (*out)[key] = std::move(value);
    } while (Eat(','));
    return Eat('}');
  }
  std::optional<JsonObject> End(JsonObject& out) {
    Space();
    if (at_ != s_.size()) return std::nullopt;
    return out;
  }
  void Space() {
    while (at_ < s_.size() && (s_[at_] == ' ' || s_[at_] == '\t' || s_[at_] == '\r' || s_[at_] == '\n')) ++at_;
  }
  bool Eat(char wanted) {
    Space();
    if (at_ >= s_.size() || s_[at_] != wanted) return false;
    ++at_;
    return true;
  }
  bool Word(const char* word) {
    const std::string w(word);
    if (s_.compare(at_, w.size(), w) != 0) return false;
    at_ += w.size();
    return true;
  }
  bool Value(Json* out, int depth) {
    if (depth > kMaxDepth) return false;
    Space();
    if (at_ >= s_.size()) return false;
    const char c = s_[at_];
    if (c == '"') {
      out->kind = Json::Kind::String;
      return String(&out->text);
    }
    if (c == '{') {
      out->kind = Json::Kind::Object;
      return ReadObject(&out->object, depth);
    }
    if (c == '[') {
      ++at_;
      out->kind = Json::Kind::Array;
      if (Eat(']')) return true;
      do {
        Json item;
        if (!Value(&item, depth + 1)) return false;
        out->items.push_back(std::move(item));
      } while (Eat(','));
      return Eat(']');
    }
    if (c == 't' || c == 'f') {
      out->kind = Json::Kind::Bool;
      out->flag = c == 't';
      return Word(c == 't' ? "true" : "false");
    }
    if (c == 'n') return Word("null");
    if (c != '-' && (c < '0' || c > '9')) return false;
    const char* begin = s_.c_str() + at_;
    char* end = nullptr;
    out->kind = Json::Kind::Number;
    out->number = std::strtod(begin, &end);
    if (end == begin) return false;
    at_ += static_cast<size_t>(end - begin);
    return std::isfinite(out->number);
  }
  bool Hex(uint32_t* out) {
    if (at_ + 4 > s_.size()) return false;
    *out = 0;
    for (int i = 0; i < 4; ++i) {
      const char c = s_[at_++];
      uint32_t digit = 0;
      if (c >= '0' && c <= '9') digit = static_cast<uint32_t>(c - '0');
      else if (c >= 'a' && c <= 'f') digit = static_cast<uint32_t>(c - 'a' + 10);
      else if (c >= 'A' && c <= 'F') digit = static_cast<uint32_t>(c - 'A' + 10);
      else return false;
      *out = *out * 16 + digit;
    }
    return true;
  }
  static void Utf8(uint32_t c, std::string* out) {
    if (c < 0x80) {
      out->push_back(static_cast<char>(c));
    } else if (c < 0x800) {
      out->push_back(static_cast<char>(0xC0 | (c >> 6)));
      out->push_back(static_cast<char>(0x80 | (c & 0x3F)));
    } else if (c < 0x10000) {
      out->push_back(static_cast<char>(0xE0 | (c >> 12)));
      out->push_back(static_cast<char>(0x80 | ((c >> 6) & 0x3F)));
      out->push_back(static_cast<char>(0x80 | (c & 0x3F)));
    } else {
      out->push_back(static_cast<char>(0xF0 | (c >> 18)));
      out->push_back(static_cast<char>(0x80 | ((c >> 12) & 0x3F)));
      out->push_back(static_cast<char>(0x80 | ((c >> 6) & 0x3F)));
      out->push_back(static_cast<char>(0x80 | (c & 0x3F)));
    }
  }
  bool String(std::string* out) {
    if (!Eat('"')) return false;
    while (at_ < s_.size()) {
      const char c = s_[at_++];
      if (c == '"') return true;
      if (c != '\\') {
        out->push_back(c);
        continue;
      }
      if (at_ >= s_.size()) return false;
      const char e = s_[at_++];
      switch (e) {
        case '"': case '\\': case '/': out->push_back(e); break;
        case 'b': out->push_back('\b'); break;
        case 'f': out->push_back('\f'); break;
        case 'n': out->push_back('\n'); break;
        case 'r': out->push_back('\r'); break;
        case 't': out->push_back('\t'); break;
        case 'u': {
          uint32_t high = 0;
          if (!Hex(&high)) return false;
          if (high >= 0xDC00 && high <= 0xDFFF) return false;
          if (high >= 0xD800 && high <= 0xDBFF) {
            uint32_t low = 0;
            if (!Word("\\u") || !Hex(&low) || low < 0xDC00 || low > 0xDFFF) return false;
            high = 0x10000 + ((high - 0xD800) << 10) + (low - 0xDC00);
          }
          Utf8(high, out);
          break;
        }
        default: return false;
      }
    }
    return false;
  }

  const std::string& s_;
  size_t at_ = 0;
};

// Typed reads with the same limits as the Swift side.
class Fields {
 public:
  static std::optional<Fields> Parse(const std::string& line) {
    auto object = JsonReader(line).Object();
    if (!object) return std::nullopt;
    return Fields(std::move(*object));
  }
  std::string Text(const char* key) const {
    const Json* v = Find(key, Json::Kind::String);
    return v ? v->text : std::string();
  }
  bool Flag(const char* key) const {
    const Json* v = Find(key, Json::Kind::Bool);
    return v && v->flag;
  }
  std::optional<double> Number(const char* key) const {
    const Json* v = Find(key, Json::Kind::Number);
    return v ? std::optional<double>(v->number) : std::nullopt;
  }
  std::optional<int64_t> Integer(const char* key) const {
    const auto n = Number(key);
    if (!n || *n != std::floor(*n) || std::fabs(*n) > 9007199254740991.0) return std::nullopt;
    return static_cast<int64_t>(*n);
  }
  std::optional<int> Coordinate(const char* key) const {
    const auto n = Number(key);
    if (!n || std::fabs(*n) > 100000) return std::nullopt;
    return static_cast<int>(std::lround(*n));
  }
  std::vector<std::string> List(const char* key) const {
    const Json* v = Find(key, Json::Kind::Array);
    if (!v) return {};
    std::vector<std::string> out;
    out.reserve(v->items.size());
    for (const Json& item : v->items) {
      if (item.kind != Json::Kind::String) return {};
      out.push_back(item.text);
    }
    return out;
  }
  const Json* Raw(const char* key) const {
    const auto it = values_.find(key);
    return it == values_.end() ? nullptr : &it->second;
  }
  bool Has(const char* key) const { return values_.count(key) > 0; }

 private:
  explicit Fields(JsonObject values) : values_(std::move(values)) {}
  const Json* Find(const char* key, Json::Kind kind) const {
    const auto at = values_.find(key);
    return at != values_.end() && at->second.kind == kind ? &at->second : nullptr;
  }
  JsonObject values_;
};

/* ───────────────────────────── the brake ───────────────────────────── */

enum class Policy { Teach, Review, Acting };

inline std::optional<Policy> PolicyFrom(const std::string& name) {
  if (name == "teach") return Policy::Teach;
  if (name == "review") return Policy::Review;
  if (name == "acting") return Policy::Acting;
  return std::nullopt;
}

struct PhysicalInput {
  enum class Kind { Move, Click, Scroll, Key } kind;
  double dx = 0;
  double dy = 0;
  int code = 0;
  bool repeated = false;
};

// Decides when a physical event is a person taking over. A trip is final for
// its epoch, so a late event can never stop, or revive, a later one.
class BrakeDetector {
 public:
  static constexpr double kMoveThreshold = 6.0;
  static constexpr double kMoveQuietSeconds = 0.5;
  static constexpr double kDoubleEscapeSeconds = 1.0;
  static constexpr int kEscape = 53;  // the wire's code, as on macOS

  explicit BrakeDetector(double last_physical_at) : last_physical_at(last_physical_at) {}

  void Arm(uint64_t next, Policy with) {
    epoch = next;
    policy = with;
    travel_x_ = travel_y_ = 0;
    last_move_at_ = last_escape_at_ = -kForever;
  }
  void Disarm() { policy.reset(); }

  // `synthetic` is true only for events that carry the session's tag.
  // Returns the cause once per arming, then stays quiet.
  const char* Consume(const PhysicalInput& input, bool synthetic, double now) {
    if (synthetic) return nullptr;
    last_physical_at = now;
    if (!policy) return nullptr;
    const char* cause = Judge(input, *policy, now);
    if (cause) policy.reset();
    return cause;
  }

  std::optional<Policy> policy;
  uint64_t epoch = 0;
  double last_physical_at;

 private:
  static constexpr double kForever = 1e18;

  const char* Judge(const PhysicalInput& input, Policy with, double now) {
    const bool acting = with == Policy::Acting;
    switch (input.kind) {
      case PhysicalInput::Kind::Move:
        if (now - last_move_at_ > kMoveQuietSeconds) travel_x_ = travel_y_ = 0;
        last_move_at_ = now;
        travel_x_ += input.dx;
        travel_y_ += input.dy;
        return acting && std::hypot(travel_x_, travel_y_) > kMoveThreshold ? "mouse_move" : nullptr;
      case PhysicalInput::Kind::Click: return acting ? "click" : nullptr;
      case PhysicalInput::Kind::Scroll: return acting ? "scroll" : nullptr;
      case PhysicalInput::Kind::Key:
        if (input.code == kEscape && !input.repeated) {
          const bool twice = now - last_escape_at_ <= kDoubleEscapeSeconds;
          last_escape_at_ = now;
          if (twice) return "double_escape";
        } else {
          last_escape_at_ = -kForever;
        }
        return with == Policy::Teach ? nullptr : "key";
    }
    return nullptr;
  }

  double travel_x_ = 0;
  double travel_y_ = 0;
  double last_move_at_ = -kForever;
  double last_escape_at_ = -kForever;
};

/* ───────────────────────────── the gate ───────────────────────────── */

// The only way input reaches the screen. Every post runs inside the lock and
// names the epoch it was planned in.
class Gate {
 public:
  explicit Gate(std::function<bool(uint64_t)> stopped) : stopped_(std::move(stopped)) {}

  bool Open(uint64_t epoch) {
    std::lock_guard<std::mutex> guard(lock_);
    open_ = stopped_(epoch) ? 0 : epoch;
    return open_ != 0;
  }
  void Close() {
    std::lock_guard<std::mutex> guard(lock_);
    open_ = 0;
  }
  bool IsOpen() {
    std::lock_guard<std::mutex> guard(lock_);
    return open_ != 0;
  }
  // The open epoch if the brake has just stopped it, else 0; closes the gate.
  uint64_t TakeStop() {
    std::lock_guard<std::mutex> guard(lock_);
    if (open_ == 0 || !stopped_(open_)) return 0;
    const uint64_t epoch = open_;
    open_ = 0;
    return epoch;
  }
  // Admit one provider call. A blocked external UI thread must never
  // hold the stop lock. Every subsequent call needs a fresh admission.
  bool Begin(uint64_t epoch) {
    std::lock_guard<std::mutex> guard(lock_);
    return epoch && open_ == epoch && !stopped_(epoch);
  }

  // `body` posts one complete gesture, never half of one.
  bool Post(uint64_t epoch, const std::function<void()>& body) {
    std::lock_guard<std::mutex> guard(lock_);
    if (epoch == 0 || open_ != epoch || stopped_(epoch)) return false;
    body();
    return true;
  }

 private:
  std::mutex lock_;
  uint64_t open_ = 0;
  std::function<bool(uint64_t)> stopped_;
};

/* ───────────────────────────── stage commands ───────────────────────────── */

enum class Tone { Cyan, Emerald, Amber, Crimson };
enum class BorderState { Off, Watching, Acting, Review, Takeover };
struct Point { int x = 0; int y = 0; };
struct Box { int x = 0; int y = 0; int w = 0; int h = 0; };

constexpr size_t kMaxText = 4000;
constexpr size_t kMaxLabel = 120;

inline size_t CodePoints(const std::string& utf8) {
  return static_cast<size_t>(std::count_if(utf8.begin(), utf8.end(), [](char c) { return (c & 0xC0) != 0x80; }));
}

// Single-line text without control characters or Unicode bidi overrides,
// trimmed and capped to `max_chars` UTF-8 code points (mirroring macOS
// `ScreenControlCommand.text(_:max:)`).
inline std::string SanitizeLine(const std::string& raw, size_t max_chars) {
  std::string out;
  out.reserve(raw.size());
  for (size_t i = 0; i < raw.size(); ++i) {
    const unsigned char ch = static_cast<unsigned char>(raw[i]);
    if (ch == '\r' || ch == '\n' || ch == '\t') {
      out.push_back(' ');
    } else if (ch == 0xE2 && i + 2 < raw.size()) {
      const unsigned char b1 = static_cast<unsigned char>(raw[i + 1]);
      const unsigned char b2 = static_cast<unsigned char>(raw[i + 2]);
      // Strip Unicode bidi marks/overrides: U+200E..U+200F, U+202A..U+202E, U+2066..U+2069.
      const bool bidi = (b1 == 0x80 && ((b2 >= 0x8E && b2 <= 0x8F) || (b2 >= 0xAA && b2 <= 0xAE))) ||
                        (b1 == 0x81 && (b2 >= 0xA6 && b2 <= 0xA9));
      if (bidi) {
        i += 2;
        continue;
      }
      out.push_back(static_cast<char>(ch));
    } else if (ch >= 0x20 && ch != 0x7F) {
      out.push_back(static_cast<char>(ch));
    }
  }
  const size_t first = out.find_first_not_of(' ');
  if (first == std::string::npos) return "";
  const size_t last = out.find_last_not_of(' ');
  out = out.substr(first, last - first + 1);
  if (max_chars == 0) return "";
  if (CodePoints(out) <= max_chars) return out;
  size_t count = 0;
  size_t cut = 0;
  while (cut < out.size()) {
    if ((static_cast<unsigned char>(out[cut]) & 0xC0) != 0x80) {
      if (count + 1 >= max_chars) break;
      ++count;
    }
    ++cut;
  }
  return out.substr(0, cut) + "\xE2\x80\xA6";
}

struct Act {
  enum class Kind { Click, Hover, Drag, Type, Press, Scroll, Window, Background } kind = Kind::Click;
  std::string action;
  std::string app;
  std::string placement;
  std::string label;
  uint32_t pid = 0;
  uint64_t window_id = 0;
  bool require_editable = false;
  bool has_point = false;
  Point at;
  std::vector<Point> points;
  bool right = false;
  int count = 1;
  std::set<std::string> modifiers;
  std::string text;  // what to type, or the key's name
  int dx = 0;
  int dy = 0;
};

struct StageCommand {
  std::string type;
  std::string id;
  std::string label;
  std::string detail;
  std::string path;
  std::string ocr_path;
  Tone tone = Tone::Cyan;
  BorderState border = BorderState::Off;
  Box rect;
  std::optional<Point> at;
  std::optional<Point> from;
  std::vector<std::vector<Point>> strokes;
  double stroke_width = 3.5;
  double seconds = 0;
  bool require_allow = false;
  bool hide_target = false;
  int64_t tag = 0;
  int64_t brake_pid = 0;
  uint64_t epoch = 0;
  int max_side = 1568;
  std::optional<int64_t> display;
  Act act;
};

inline std::optional<Point> PointFromJson(const Json& item) {
  auto coord = [](const Json& v) -> std::optional<int> {
    if (v.kind != Json::Kind::Number || !std::isfinite(v.number) || std::fabs(v.number) > 100000) return std::nullopt;
    return static_cast<int>(std::lround(v.number));
  };
  if (item.kind == Json::Kind::Object) {
    const auto ix = item.object.find("x");
    const auto iy = item.object.find("y");
    if (ix == item.object.end() || iy == item.object.end()) return std::nullopt;
    const auto px = coord(ix->second);
    const auto py = coord(iy->second);
    if (!px || !py) return std::nullopt;
    return Point{*px, *py};
  }
  if (item.kind == Json::Kind::Array && item.items.size() == 2) {
    const auto px = coord(item.items[0]);
    const auto py = coord(item.items[1]);
    if (!px || !py) return std::nullopt;
    return Point{*px, *py};
  }
  return std::nullopt;
}

inline std::optional<std::vector<Point>> PointsFromJson(const Json& array, size_t max_points = 256) {
  if (array.kind != Json::Kind::Array || array.items.size() < 2 || array.items.size() > max_points) return std::nullopt;
  std::vector<Point> pts;
  pts.reserve(array.items.size());
  for (const Json& item : array.items) {
    const auto p = PointFromJson(item);
    if (!p) return std::nullopt;
    pts.push_back(*p);
  }
  return pts;
}

inline std::optional<std::vector<std::vector<Point>>> StrokesOf(const Fields& f) {
  constexpr size_t kMaxStrokes = 64;
  constexpr size_t kMaxTotalPoints = 4096;
  if (const Json* raw = f.Raw("strokes"); raw && raw->kind == Json::Kind::Array && !raw->items.empty() && raw->items.size() <= kMaxStrokes) {
    std::vector<std::vector<Point>> out;
    out.reserve(raw->items.size());
    size_t total = 0;
    for (const Json& stroke : raw->items) {
      auto pts = PointsFromJson(stroke, kMaxTotalPoints);
      if (!pts) return std::nullopt;
      total += pts->size();
      if (total > kMaxTotalPoints) return std::nullopt;
      out.push_back(std::move(*pts));
    }
    return out;
  }
  if (const Json* raw_points = f.Raw("points")) {
    auto pts = PointsFromJson(*raw_points, kMaxTotalPoints);
    if (!pts) return std::nullopt;
    return std::vector<std::vector<Point>>{std::move(*pts)};
  }
  return std::nullopt;
}

inline std::optional<Point> PointOf(const Fields& f, const char* x = "x", const char* y = "y") {
  const auto px = f.Coordinate(x);
  const auto py = f.Coordinate(y);
  if (!px || !py) return std::nullopt;
  return Point{*px, *py};
}

inline std::optional<Act> ActOf(const Fields& f) {
  Act act;
  for (const std::string& name : f.List("modifiers")) {
    // A modifier this build does not know changes what a key does: refuse it.
    if (name != "cmd" && name != "shift" && name != "option" && name != "control") return std::nullopt;
    act.modifiers.insert(name);
  }
  const std::string op = f.Text("op");
  const auto at = PointOf(f);
  const auto pid = f.Integer("pid").value_or(0);
  if (pid > 0 && pid <= std::numeric_limits<uint32_t>::max()) act.pid = static_cast<uint32_t>(pid);
  const auto wid = f.Integer("windowId").value_or(0);
  if (wid > 0) act.window_id = static_cast<uint64_t>(wid);
  act.require_editable = f.Flag("requireEditable");
  if (op == "window") {
    act.kind = Act::Kind::Window;
    act.app = f.Text("app");
    act.action = f.Text("action");
    act.placement = f.Text("placement");
    static const std::set<std::string> placements{
      "left", "right", "top", "bottom", "full", "center",
      "top-left", "top-right", "bottom-left", "bottom-right",
      "left-third", "center-third", "right-third", "left-two-thirds", "right-two-thirds"
    };
    if (act.app.empty() || CodePoints(act.app) > 80 || act.app.find_first_of("\\/:\"*?<>|") != std::string::npos ||
        act.app.find("..") != std::string::npos || act.app.find('\0') != std::string::npos ||
        (act.action != "open" && act.action != "focus" && !(act.action == "tile" && placements.count(act.placement)))) return std::nullopt;
    return act;
  }
  if (op == "background") {
    act.kind = Act::Kind::Background;
    act.action = f.Text("action");
    act.text = f.Text("text");
    act.label = f.Text("label");
    act.has_point = at.has_value();
    if (at) act.at = *at;
    if (!act.pid || !act.modifiers.empty()) return std::nullopt;
    if (act.action == "click" && at && act.text.empty()) return act;
    if (act.action == "type" && !act.text.empty() && act.text.find('\0') == std::string::npos && CodePoints(act.text) <= kMaxText) return act;
    return std::nullopt;
  }
  if (op == "click") {
    if (!at) return std::nullopt;
    act.at = *at;
    act.right = f.Text("button") == "right";
    act.count = static_cast<int>(std::clamp(f.Number("count").value_or(1), 1.0, 3.0));
    return act;
  }
  if (op == "hover") {
    if (!at) return std::nullopt;
    act.kind = Act::Kind::Hover;
    act.at = *at;
    return act;
  }
  if (op == "drag") {
    if (const Json* raw = f.Raw("points")) {
      auto pts = PointsFromJson(*raw, 256);
      if (!pts) return std::nullopt;
      act.kind = Act::Kind::Drag;
      act.points = std::move(*pts);
      return act;
    }
    if (const auto from = PointOf(f, "fromX", "fromY"); from && at) {
      act.kind = Act::Kind::Drag;
      act.points = {*from, *at};
      return act;
    }
    return std::nullopt;
  }
  if (op == "type") {
    act.kind = Act::Kind::Type;
    act.text = f.Text("text");
    if (act.text.empty() || CodePoints(act.text) > kMaxText) return std::nullopt;
    return act;
  }
  if (op == "press") {
    act.kind = Act::Kind::Press;
    act.text = f.Text("key");
    std::transform(act.text.begin(), act.text.end(), act.text.begin(), [](char c) { return c >= 'A' && c <= 'Z' ? static_cast<char>(c + 32) : c; });
    if (act.text.empty()) return std::nullopt;
    return act;
  }
  if (op == "scroll") {
    const auto dx = f.Number("dx");
    const auto dy = f.Number("dy");
    if (!at || !dx || !dy) return std::nullopt;
    act.kind = Act::Kind::Scroll;
    act.at = *at;
    act.dx = static_cast<int>(std::clamp(*dx, -100.0, 100.0));
    act.dy = static_cast<int>(std::clamp(*dy, -100.0, 100.0));
    return act;
  }
  return std::nullopt;
}

// Nothing for junk, and for commands this build does not know.
inline std::optional<StageCommand> ParseStageCommand(const std::string& line) {
  const auto parsed = Fields::Parse(line);
  if (!parsed) return std::nullopt;
  const Fields& f = *parsed;
  StageCommand c;
  c.type = f.Text("type");
  c.id = SanitizeLine(f.Text("id"), 64);
  c.label = SanitizeLine(f.Text("label"), kMaxLabel);
  c.detail = SanitizeLine(f.Text("detail"), kMaxLabel);
  c.path = f.Text("path");
  c.at = PointOf(f);
  c.from = PointOf(f, "fromX", "fromY");
  c.display = f.Integer("displayId");
  const std::string tone = f.Text("tone");
  c.tone = tone == "emerald" ? Tone::Emerald : tone == "amber" ? Tone::Amber : tone == "crimson" ? Tone::Crimson : Tone::Cyan;
  const bool has_id = !c.id.empty();
  bool has_rect = false;
  if (c.at) {
    const auto w = f.Coordinate("width");
    const auto h = f.Coordinate("height");
    if (w && h && *w > 0 && *h > 0) {
      c.rect = Box{c.at->x, c.at->y, *w, *h};
      has_rect = true;
    }
  }
  const auto epoch = f.Integer("epoch");
  c.epoch = epoch && *epoch > 0 ? static_cast<uint64_t>(*epoch) : 0;

  if (c.type == "start") {
    c.path = f.Text("latchPath");
    c.tag = f.Integer("tag").value_or(0);
    c.brake_pid = f.Integer("brakePid").value_or(0);
    if (c.tag == 0 || c.path.empty() || c.brake_pid <= 1 || c.brake_pid > std::numeric_limits<uint32_t>::max()) return std::nullopt;
    return c;
  }
  if (c.type == "ring") return has_id && has_rect ? std::optional<StageCommand>(c) : std::nullopt;
  if (c.type == "arrow") return has_id && c.at ? std::optional<StageCommand>(c) : std::nullopt;
  if (c.type == "strokes") {
    auto strokes = StrokesOf(f);
    if (!has_id || !strokes) return std::nullopt;
    c.strokes = std::move(*strokes);
    const double raw_width = f.Number("width").value_or(f.Number("strokeWidth").value_or(3.5));
    c.stroke_width = std::clamp(raw_width, 1.0, 24.0);
    return c;
  }
  if (c.type == "ripple") return c.at ? std::optional<StageCommand>(c) : std::nullopt;
  if (c.type == "cursor") {
    c.seconds = std::clamp(f.Number("ms").value_or(180) / 1000.0, 0.0, 3.0);
    return c;
  }
  if (c.type == "border") {
    const std::string state = f.Text("state");
    if (state == "off") c.border = BorderState::Off;
    else if (state == "watching") c.border = BorderState::Watching;
    else if (state == "acting") c.border = BorderState::Acting;
    else if (state == "review") c.border = BorderState::Review;
    else if (state == "takeover") c.border = BorderState::Takeover;
    else return std::nullopt;
    return c;
  }
  if (c.type == "countdown") {
    if (!has_id || !has_rect || c.label.empty()) return std::nullopt;
    c.seconds = std::clamp(f.Number("seconds").value_or(3), 0.1, 120.0);
    c.require_allow = f.Flag("requireAllow");
    c.hide_target = f.Flag("hideTarget");
    return c;
  }
  if (c.type == "gate") return c.epoch > 0 ? std::optional<StageCommand>(c) : std::nullopt;
  if (c.type == "act") {
    const auto act = ActOf(f);
    if (!has_id || c.epoch == 0 || !act) return std::nullopt;
    c.act = *act;
    return c;
  }
  if (c.type == "look") {
    if (!has_id || c.path.empty()) return std::nullopt;
    c.max_side = static_cast<int>(std::clamp(f.Number("maxSide").value_or(1568), 320.0, 8192.0));
    c.ocr_path = f.Text("ocrPath");
    return c;
  }
  if (c.type == "say" && !c.label.empty()) return c;
  if (c.type == "tree" || c.type == "inspect" || c.type == "displays") return has_id ? std::optional<StageCommand>(c) : std::nullopt;
  if (c.type == "clear" || c.type == "gate_close" || c.type == "quit") return c;
  return std::nullopt;
}

}  // namespace screen_control
