import { expect, it } from "vitest";
import { normalizeDepRootRelPath } from "./depTreeManifest";

it.each([
  ["node_modules", "node_modules"],
  ["\\apps\\web\\node_modules\\", "apps/web/node_modules"],
  ["../node_modules", null],
  ["apps/./node_modules", null],
  ["C:/node_modules", null],
  ["C:node_modules", null],
  ["node_modules:stream", null],
  ["node_modules\0", null],
])("the dependency folder %j is %j below the lane", (given, expected) => {
  expect(normalizeDepRootRelPath(given)).toBe(expected);
});
