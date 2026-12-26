import Foundation

// Compile alongside apps/ios/ADE/Views/Work/LiveInputQueue.swift.
// Model a 60 Hz finger and a delayed reply. This measures submission
// cadence, excluding host rendering, video encoding and phone decoding.
@main
struct DesktopInputProbe {
  struct Input {
    let index: Int
    let hover: Bool
  }

  @MainActor
  static func run(roundTripMS: Int, window: Int, ordered: Bool) async throws {
    // Physical shares have twelve slots and can send the next hover once
    // the absolute click is on the wire. Other clicks are reply barriers.
    let physicalClick = ordered && window == 12
    let queue = LiveInputQueue<Input>(maxPipelinedInFlight: window)
    let clock = ContinuousClock()
    let start = clock.now
    var last = -1
    var active = 0
    var peak = 0
    var clickCompleted = false
    var tappedAt = start
    var submissionMs = 0.0
    var moves = [ContinuousClock.Instant]()

    func submit(_ index: Int, hover: Bool = true) {
      queue.enqueue(
        Input(index: index, hover: hover),
        replacesPrevious: hover, pipelineable: hover || physicalClick,
        followsPipelined: ordered && !hover,
        discardsTrailingPipelined: ordered && !hover,
        merge: { previous, next in previous.hover && next.hover ? next : nil },
        send: { event in
          precondition(event.index > last, "Move sent out of order")
          if !event.hover {
            submissionMs = (clock.now - tappedAt) / Duration.milliseconds(1)
            if ordered {
              precondition(last < 179, "Unsent hover was not replaced by the absolute click")
            } else {
              precondition(active == 0 && last == 179, "Click overtook the last move")
            }
          } else if event.index > 180 {
            precondition(last == 180, "Move overtook the click")
            if !physicalClick { precondition(clickCompleted, "Move crossed a reply barrier") }
          } else {
            moves.append(clock.now)
          }
          last = event.index
          active += 1
          peak = max(peak, active)
          precondition(active <= window + (ordered && !event.hover ? 1 : 0))
          try await Task.sleep(for: .milliseconds(roundTripMS))
          active -= 1
          if !event.hover { clickCompleted = true }
        },
        onFailure: { fatalError("Send failed: \($0)") },
        onOverflow: { fatalError("Dropped \($0) pending actions") }
      )
    }

    for index in 0..<180 {
      try await clock.sleep(until: start + .seconds(Double(index) / 60))
      submit(index)
    }
    tappedAt = clock.now
    submit(180, hover: false)
    submit(181)
    while queue.isBusy {
      precondition(clock.now < start + .seconds(10), "Queue stalled")
      try await Task.sleep(for: .milliseconds(2))
    }
    precondition(last == 181 && clickCompleted && active == 0)
    let gaps = zip(moves, moves.dropFirst()).map { a, b in
      (b - a) / Duration.milliseconds(1)
    }.sorted()
    guard !gaps.isEmpty else { fatalError("Insufficient samples") }
    print(String(
      format: "RTT %3d ms | window %d | %3d/180 moves | %4.1f moves/s | median gap %5.1f ms | p95 %5.1f ms | peak %d | %@ click submission %.2f ms",
      roundTripMS, window, moves.count, Double(moves.count) / 3,
      gaps[gaps.count / 2], gaps[gaps.count * 95 / 100], peak, ordered ? "ordered" : "serial", submissionMs
    ))
  }

  static func main() async throws {
    for latency in [5, 40, 80, 112, 150] {
      try await run(roundTripMS: latency, window: 1, ordered: false)
      try await run(roundTripMS: latency, window: 6, ordered: false)
      try await run(roundTripMS: latency, window: 6, ordered: true)
      try await run(roundTripMS: latency, window: 12, ordered: true)
    }
  }
}
