import { describe, expect, it } from "vitest";
import { PACKAGE_NAME } from "../src/index.ts";

describe("@ns/tools", () => {
  it("loads", () => {
    expect(PACKAGE_NAME).toBe("@ns/tools");
  });
});
