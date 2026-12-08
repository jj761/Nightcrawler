import { describe, expect, it } from "vitest";
import { PACKAGE_NAME } from "../src/index.ts";

describe("@ns/lab", () => {
  it("loads", () => {
    expect(PACKAGE_NAME).toBe("@ns/lab");
  });
});
