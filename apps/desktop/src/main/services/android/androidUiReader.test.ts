import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";
import { recordCuaFallback } from "../analytics/cuaProductAnalytics";
import { createAndroidUiReaders } from "./androidUiReader";

vi.mock("../analytics/cuaProductAnalytics", () => ({ recordCuaFallback: vi.fn() }));
vi.mock("node:child_process", async (original) => ({
  ...await original<typeof import("node:child_process")>(),
  spawn: () => child,
}));

const child = Object.assign(new EventEmitter(), {
  stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
});

it("keeps fresh reads separate and reports a killed Android reader without sending device output", async () => {
  const readers = createAndroidUiReaders(new AbortController().signal);
  const read = () => readers.read("lane", { adbPath: "adb", serial: "emulator-5554" });
  let requests = 0;
  child.stdin.on("data", (chunk) => {
    if (chunk.toString() !== "T") return;
    if (++requests === 1) {
      child.stdout.write('{"bounds":[0,0,100,200],"text":"Wi-Fi",');
      child.stdout.write('"checkable":true,"checked":false}\n');
    } else {
      child.stderr.write("Killed private-device-details");
      child.emit("close", 137);
    }
  });
  const [first, next] = await Promise.all([read(), read()]);
  expect(first?.elements).toMatchObject([{ text: "Wi-Fi", checked: false }]);
  expect(next).toBeNull();
  expect(recordCuaFallback).toHaveBeenCalledWith({ surface: "android", kind: "tree", reason: "cua_ui_reader_stderr" });
  await readers.clear();
});
