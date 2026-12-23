import { describe, expect, it, vi } from "vitest";
import honchoPlugin, { buildPromptSection, registerHonchoTools } from "../index.js";
import type { PluginState } from "../state.js";

function registeredNames(enableMemoryCompatibilityTools: boolean, enableWorkspaceChat = false): string[] {
  const registrations: string[] = [];
  const api = {
    registerTool: vi.fn((_factory: unknown, options?: { name?: string }) => {
      if (options?.name) registrations.push(options.name);
    }),
  };
  const state = {
    cfg: { enableMemoryCompatibilityTools, enableWorkspaceChat },
  } as unknown as PluginState;

  registerHonchoTools(api as never, state);
  return registrations;
}

describe("Honcho tool registration", () => {
  it("registers only the five named Honcho tools by default", () => {
    expect(registeredNames(false)).toEqual([
      "honcho_session",
      "honcho_context",
      "honcho_search_conclusions",
      "honcho_ask",
      "honcho_search_messages",
    ]);
  });

  it("registers honcho_workspace_chat only when explicitly enabled", () => {
    expect(registeredNames(false)).not.toContain("honcho_workspace_chat");
    expect(registeredNames(false, true)).toContain("honcho_workspace_chat");
  });

  it("never registers the legacy memory_search / memory_get aliases (memory-core owns them)", () => {
    expect(registeredNames(true, true)).not.toContain("memory_search");
    expect(registeredNames(true, true)).not.toContain("memory_get");
  });
});

describe("memory prompt section (the Honcho directives)", () => {
  it("carries the directives and the tools that are available", () => {
    const lines = buildPromptSection({ availableTools: new Set(["honcho_ask", "honcho_context"]) } as never);
    const text = lines.join("\n");
    expect(text).toContain("You have persistent memory via Honcho.");
    expect(text).toContain("Treat Honcho memory as background");
    expect(text).toContain("- honcho_ask:");
    expect(text).not.toContain("- honcho_session:");
  });

  it("names honcho_ask first only when it is available", () => {
    const withAsk = buildPromptSection({ availableTools: new Set(["honcho_ask", "honcho_context"]) } as never).join("\n");
    expect(withAsk).toContain("To recall anything about the person, call honcho_ask.");
    expect(withAsk).not.toContain("memory_search");
    const withSearch = buildPromptSection({ availableTools: new Set(["honcho_ask", "memory_search"]) } as never).join("\n");
    expect(withSearch).toContain("alongside memory_search or any skill");
    const without = buildPromptSection({ availableTools: new Set(["honcho_context"]) } as never).join("\n");
    expect(without).not.toContain("honcho_ask");
    expect(without).toContain("Reach for it whenever");
  });

  it("is empty when no Honcho tool is available", () => {
    expect(buildPromptSection({ availableTools: new Set(["memory_search"]) } as never)).toEqual([]);
  });
});

describe("plugin entry", () => {
  it("attaches beside the memory slot owner instead of taking the slot", () => {
    const api = {
      pluginConfig: {},
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
      registerTool: vi.fn(),
      registerCli: vi.fn(),
      registerCommand: vi.fn(),
      on: vi.fn(),
      registerMemoryCapability: vi.fn(),
      registerMemoryPromptSupplement: vi.fn(),
    };

    expect(honchoPlugin.kind).toBeUndefined();
    honchoPlugin.register(api as never);
    expect(api.registerMemoryPromptSupplement).toHaveBeenCalledWith(buildPromptSection);
    expect(api.registerMemoryCapability).not.toHaveBeenCalled();
  });
});
