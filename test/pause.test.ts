import { AuthenticationError, HonchoError } from "@honcho-ai/sdk";
import { expect, it } from "vitest";
import { outOfCredits, pauseNote, setPaused } from "../pause.js";

const REASON = "Insufficient credits. Please add credits at https://app.honcho.dev/billing or enable auto top-up.";

it("only a 402 counts as out of credits, in Honcho's words", () => {
  expect(outOfCredits(new HonchoError(`Payment required: ${REASON}`, 402))).toBe(REASON);
  expect(outOfCredits(new AuthenticationError())).toBeUndefined();
  expect(outOfCredits(new Error("Payment required"))).toBeUndefined();
});

it("a chat is told of a pause while it lasts, and that it ended", () => {
  expect(pauseNote("a")).toBe("");

  setPaused(REASON);
  expect(pauseNote("a")).toContain(REASON);
  expect(pauseNote("a")).toContain(REASON);

  setPaused();
  expect(pauseNote("a")).toContain("saving again");
  // A chat that wasn't open during the pause hears nothing about it.
  expect(pauseNote("b")).toBe("");
});
