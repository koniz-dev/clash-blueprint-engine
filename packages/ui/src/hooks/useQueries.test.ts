// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_GAME_RULES, VillageEditor } from "@clash/engine";
import { storyCatalog, storyRuleSet } from "../story-fixtures";
import { useQueries } from "./useQueries";

function editorWithBase() {
  const editor = VillageEditor.forGridSize(44, storyCatalog, 8);
  editor.addBuilding("town_hall", { x: 20, y: 20 });
  editor.addBuilding("cannon", { x: 10, y: 10 });
  return editor;
}

describe("useQueries", () => {
  it("logs when validation runs without a rule set", () => {
    const pushLog = vi.fn();
    const { result } = renderHook(() =>
      useQueries(editorWithBase(), storyCatalog, DEFAULT_GAME_RULES, undefined, undefined, pushLog),
    );
    act(() => result.current.runValidation());
    expect(pushLog).toHaveBeenCalledWith("info", "No rule set loaded");
    expect(result.current.validation).toBeNull();
  });

  it("runs validation into panel state", () => {
    const pushLog = vi.fn();
    const { result } = renderHook(() =>
      useQueries(
        editorWithBase(),
        storyCatalog,
        DEFAULT_GAME_RULES,
        storyRuleSet,
        undefined,
        pushLog,
      ),
    );

    act(() => result.current.runValidation());
    expect(result.current.validation).not.toBeNull();
  });

  it("runs the synchronous AI fallback and resets", async () => {
    const pushLog = vi.fn();
    const { result } = renderHook(() =>
      useQueries(
        editorWithBase(),
        storyCatalog,
        DEFAULT_GAME_RULES,
        storyRuleSet,
        undefined,
        pushLog,
      ),
    );

    await act(async () => {
      await result.current.runAi();
    });
    await waitFor(() => expect(result.current.ai).not.toBeNull());

    act(() => result.current.reset());
    expect(result.current.validation).toBeNull();
    expect(result.current.ai).toBeNull();
  });

  it("prefers the off-thread analyze runner when provided", async () => {
    const pushLog = vi.fn();
    const report = { recommendations: [], defenseScore: { overall: 50, grade: "C" } };
    const analyzeAsync = vi.fn().mockResolvedValue(report);
    const { result } = renderHook(() =>
      useQueries(
        editorWithBase(),
        storyCatalog,
        DEFAULT_GAME_RULES,
        storyRuleSet,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        analyzeAsync as any,
        pushLog,
      ),
    );

    await act(async () => {
      await result.current.runAi();
    });
    expect(analyzeAsync).toHaveBeenCalledTimes(1);
    expect(result.current.ai).toBe(report);
  });

  describe("stale async results", () => {
    const report = (n: number) => ({
      recommendations: Array.from({ length: n }, () => ({})),
      defenseScore: { overall: 50, grade: "C" },
    });

    /** analyzeAsync whose calls resolve only when the test says so. */
    function deferredAnalyzer() {
      const pending: Array<{ resolve: (r: unknown) => void; reject: (e: unknown) => void }> = [];
      const fn = vi.fn(
        () =>
          new Promise((resolve, reject) => {
            pending.push({ resolve, reject });
          }),
      );
      return { fn, pending };
    }

    function setup(analyzeAsync: unknown, editor = editorWithBase()) {
      const pushLog = vi.fn();
      const hook = renderHook(() =>
        useQueries(
          editor,
          storyCatalog,
          DEFAULT_GAME_RULES,
          storyRuleSet,
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          analyzeAsync as any,
          pushLog,
        ),
      );
      return { ...hook, editor, pushLog };
    }

    it("discards a result when the layout changed while the worker ran", async () => {
      const { fn, pending } = deferredAnalyzer();
      const { result, editor } = setup(fn);

      let run!: Promise<void>;
      act(() => {
        run = result.current.runAi();
      });
      expect(result.current.aiLoading).toBe(true);
      editor.addBuilding("cannon", { x: 30, y: 30 }); // edit mid-flight

      await act(async () => {
        pending[0]!.resolve(report(1));
        await run;
      });
      expect(result.current.ai).toBeNull();
      expect(result.current.aiLoading).toBe(false);
    });

    it("keeps only the newest of overlapping runs, whatever order they finish", async () => {
      const { fn, pending } = deferredAnalyzer();
      const { result } = setup(fn);

      let first!: Promise<void>;
      let second!: Promise<void>;
      act(() => {
        first = result.current.runAi();
      });
      act(() => {
        second = result.current.runAi();
      });

      const newest = report(2);
      await act(async () => {
        pending[1]!.resolve(newest);
        await second;
      });
      expect(result.current.ai).toBe(newest);
      expect(result.current.aiLoading).toBe(false);

      // The older run finishing late must not overwrite the newer result.
      await act(async () => {
        pending[0]!.resolve(report(1));
        await first;
      });
      expect(result.current.ai).toBe(newest);
    });

    it("keeps the spinner while a newer run is still in flight", async () => {
      const { fn, pending } = deferredAnalyzer();
      const { result } = setup(fn);

      let first!: Promise<void>;
      act(() => {
        first = result.current.runAi();
      });
      act(() => {
        void result.current.runAi();
      });
      await act(async () => {
        pending[0]!.resolve(report(1));
        await first;
      });
      expect(result.current.ai).toBeNull();
      expect(result.current.aiLoading).toBe(true);
    });

    it("discards results and errors that land after reset()", async () => {
      const { fn, pending } = deferredAnalyzer();
      const { result, pushLog } = setup(fn);

      let ok!: Promise<void>;
      act(() => {
        ok = result.current.runAi();
      });
      act(() => result.current.reset());
      expect(result.current.aiLoading).toBe(false);
      await act(async () => {
        pending[0]!.resolve(report(1));
        await ok;
      });
      expect(result.current.ai).toBeNull();

      let failing!: Promise<void>;
      act(() => {
        failing = result.current.runAi();
      });
      act(() => result.current.reset());
      await act(async () => {
        pending[1]!.reject(new Error("worker crashed"));
        await failing;
      });
      expect(pushLog).not.toHaveBeenCalledWith("error", expect.stringContaining("worker crashed"));
      expect(result.current.aiLoading).toBe(false);
    });
  });
});
