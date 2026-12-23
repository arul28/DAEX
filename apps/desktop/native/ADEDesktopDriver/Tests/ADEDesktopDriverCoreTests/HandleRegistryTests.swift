import XCTest
@testable import ADEDesktopDriverCore

final class HandleRegistryTests: XCTestCase {
    func testResolvesAHandleFromItsOwnObservation() throws {
        let registry = HandleRegistry()
        registry.record(laneId: "lane", observationId: "obs1", elementCount: 3)
        let handle = HandleRegistry.handle(observationId: "obs1", index: 2)
        XCTAssertEqual(handle, "obs-obs1:e:2")
        XCTAssertEqual(try registry.resolve(handle, laneId: "lane"), ResolvedHandle(observationId: "obs1", index: 2))
    }

    func testRefusesAHandleFromAnObservationRetentionDropped() {
        let registry = HandleRegistry(retention: 2)
        registry.record(laneId: "lane", observationId: "a", elementCount: 5)
        registry.record(laneId: "lane", observationId: "b", elementCount: 5)
        let dropped = registry.record(laneId: "lane", observationId: "c", elementCount: 5)
        XCTAssertEqual(dropped, ["a"])
        XCTAssertThrowsError(try registry.resolve("obs-a:e:1", laneId: "lane")) { error in
            XCTAssertEqual(error as? HandleError, .expired("obs-a:e:1"))
            XCTAssertEqual((error as? HandleError)?.driverError.code, DriverErrorCode.handleExpired)
        }
        XCTAssertNoThrow(try registry.resolve("obs-c:e:1", laneId: "lane"))
    }

    func testRefusesAnIndexItsObservationNeverHad() {
        let registry = HandleRegistry()
        registry.record(laneId: "lane", observationId: "obs1", elementCount: 2)
        XCTAssertThrowsError(try registry.resolve("obs-obs1:e:2", laneId: "lane")) { error in
            XCTAssertEqual(error as? HandleError, .outOfRange("obs-obs1:e:2"))
        }
    }

    func testRefusesAMalformedHandleRatherThanGuessing() {
        let registry = HandleRegistry()
        registry.record(laneId: "lane", observationId: "obs1", elementCount: 4)
        for bad in ["", "obs1:e:1", "obs-obs1:1", "obs-obs1:e:", "obs-:e:1", "obs-obs1:e:x"] {
            XCTAssertThrowsError(try registry.resolve(bad, laneId: "lane"), "\"\(bad)\" should not resolve") { error in
                XCTAssertEqual((error as? HandleError)?.driverError.code, DriverErrorCode.invalidArgument)
            }
        }
    }

    func testRerecordingAnObservationDoesNotDuplicateIt() {
        let registry = HandleRegistry(retention: 2)
        registry.record(laneId: "lane", observationId: "a", elementCount: 1)
        registry.record(laneId: "lane", observationId: "a", elementCount: 4)
        XCTAssertEqual(registry.activeObservationIds, ["a"])
        XCTAssertNoThrow(try registry.resolve("obs-a:e:3", laneId: "lane"))
    }

    func testNewestObservationIsTheOneTextTargetingWillUse() {
        let registry = HandleRegistry()
        registry.record(laneId: "lane", observationId: "a", elementCount: 1)
        registry.record(laneId: "lane", observationId: "b", elementCount: 1)
        XCTAssertEqual(registry.newestObservationId(laneId: "lane"), "b")
        registry.forget(observationId: "b")
        XCTAssertEqual(registry.newestObservationId(laneId: "lane"), "a")
        registry.reset()
        XCTAssertNil(registry.newestObservationId(laneId: "lane"))
    }

    /// One driver serves every lane. Another agent's reading must not become
    /// this one's "latest", expire its handles, or be a target for it.
    func testLanesNeverShareObservations() {
        let registry = HandleRegistry(retention: 2)
        registry.record(laneId: "a", observationId: "a1", elementCount: 3)
        for id in ["b1", "b2", "b3"] { registry.record(laneId: "b", observationId: id, elementCount: 3) }
        XCTAssertEqual(registry.newestObservationId(laneId: "a"), "a1")
        XCTAssertNoThrow(try registry.resolve("obs-a1:e:1", laneId: "a"))
        XCTAssertThrowsError(try registry.resolve("obs-b3:e:1", laneId: "a"))
        XCTAssertEqual(registry.forget(laneId: "b"), ["b2", "b3"])
        XCTAssertNil(registry.newestObservationId(laneId: "b"))
        XCTAssertEqual(registry.newestObservationId(laneId: "a"), "a1")
    }
}
