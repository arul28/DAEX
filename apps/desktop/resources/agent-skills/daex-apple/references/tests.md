# Tests on the lane's device

`apple test` runs `xcodebuild test` on this lane's device, with parallel
testing off and DerivedData in the lane's cache
(`.ade/cache/ios-simulator/DerivedData`), which DAEX deletes with the lane. One
test run goes at a time on the Mac (`APPLE_TEST_RUN_BUSY`: wait, then run
again). A failing test comes back as `passed: false` with the failures, the
log path and `reason` (xcodebuild's own error, such as a `--only` target that
"isn't a member of the specified test plan or scheme"), and the command exits
1. A run where no test ran (an `--only` that matched nothing) is a failure
too, never "passed". `--text` prints the counts (XCTest and Swift
Testing together), each failing test with its file, line and message, then
xcodebuild's own failure lines, the log and the result bundle; `--json` has
the same as `failures: [{test, file, line, message}]`. An XCTest name there
(`ADETests/SyncTests/testX`) is what `--only` takes: `Target/Class/test`, or
`Target/Class` and `Target` for wider filters. The first part is the test
target, not a suite name.

Stop the command to stop the run: DAEX ends `xcodebuild` with it. A run stops
by itself after 30 minutes. For a longer suite, pass `--timeout-ms` (2 hours at
most).

A test that crashes, exits the process or hits its time allowance counts as
failed: `12 run, 6 failed (4 crashed)`. `--json` has the number as
`testsCrashed` and every name in `crashedTests`; the failure's message is the
crash's own line (`LoginTests.swift:4: Fatal error: …`). The counts come from
the `.xcresult`, and from the log when the run left no readable one (a run
that `apple test` timed out). Do not read them from the log yourself: after a
crash xcodebuild starts the process again, and its last totals can say
"Executed 0 tests, with 0 failures".
