import { beforeEach, describe, expect, it, vi } from "vitest";
import { registerSubagentHooks, subagentParentMap } from "../hooks/subagent.js";

describe("subagent hooks", () => {
  beforeEach(() => {
    subagentParentMap.clear();
  });

  it("records the requester agent for the spawned run", () => {
    const handlers = new Map<string, (event: unknown, ctx: any) => void>();
    const api = {
      on: vi.fn((name: string, handler: (event: unknown, ctx: any) => void) => {
        handlers.set(name, handler);
      }),
    };

    registerSubagentHooks(api as never);

    expect(api.on).toHaveBeenCalledTimes(1);
    expect(api.on).toHaveBeenCalledWith("subagent_spawned", expect.any(Function));

    const childSessionKey = "agent:research:subagent:child";
    handlers.get("subagent_spawned")!({ childSessionKey, runId: "child-run" }, {
      requesterSessionKey: "agent:planner:main",
    });

    expect(subagentParentMap.get(childSessionKey)).toEqual({ runId: "child-run", parentAgentId: "planner" });
  });

  it("records the spawned run without a parent for opaque requester keys", () => {
    let handler: ((event: unknown, ctx: any) => void) | undefined;
    const api = {
      on: vi.fn((_name: string, registered: (event: unknown, ctx: any) => void) => {
        handler = registered;
      }),
    };

    registerSubagentHooks(api as never);
    const childSessionKey = "agent:research:subagent:child";
    handler!({ childSessionKey, runId: "child-run" }, { requesterSessionKey: "opaque-session" });

    const spawn = subagentParentMap.get(childSessionKey);
    expect(spawn?.runId).toBe("child-run");
    expect(spawn?.parentAgentId).toBeUndefined();
  });
});
