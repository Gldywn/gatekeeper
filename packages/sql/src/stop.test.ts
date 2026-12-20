import { describe, expect, it } from "vitest";
import { parseStopNote } from "./stop";

describe("reading a stop note back", () => {
  it("leaves a database error nobody stopped alone", () => {
    expect(parseStopNote("relation does not exist")).toBeNull();
  });

  it("splits who asked and when from the database's own words", () => {
    expect(
      parseStopNote(
        "Stop requested by the operator after 1m 58s. The query then ended with: canceling statement due to user request",
      ),
    ).toEqual({
      stop: "Stop requested by you after 1m 58s.",
      message: "canceling statement due to user request",
    });
    expect(
      parseStopNote(
        "Stop requested by auto-stop at the 5 min limit set on this connection. The query then ended with: x",
      ),
    ).toEqual({
      stop: "Auto-stop requested at the 5 min limit set on this connection.",
      message: "x",
    });
  });

  it("keeps a requester it does not know and a multi-line message", () => {
    expect(parseStopNote("Stop requested by someone. The query then ended with: a\nb")).toEqual({
      stop: "Stop requested by someone.",
      message: "a\nb",
    });
  });
});
