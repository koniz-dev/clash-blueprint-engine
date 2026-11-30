import { useCallback, useRef, useState } from "react";
import type { BuildingCatalog, BuildingDefinition, GameRules, VillageEditor } from "@clash/engine";
import { ValidationEngine, type RuleSet, type ValidationReport } from "@clash/rules-engine";
import { recommendImprovements, type AiReport } from "@clash/ai";
import type { VillageSnapshot } from "@clash/engine";
import type { PushLog } from "./useLog";

/** Off-thread AI runner (e.g. a Web Worker). Keeps `@clash/ui` worker-agnostic. */
export type AnalyzeAsync = (input: {
  snapshot: VillageSnapshot;
  definitions: BuildingDefinition[];
}) => Promise<AiReport>;

/**
 * On-demand read models — validation and AI recommendations — stored in React
 * state for the side panels. These are *queries*: they never mutate the village.
 * `reset` clears them (called when a new layout loads). (Defense scoring is now
 * continuous — see `useLiveAnalysis` — so there is no on-demand analysis here.)
 *
 * Off-thread AI runs are guarded against races: each run takes a generation
 * number and captures the layout it analyzed. A result is dropped when a newer
 * run started, `reset` ran, or the layout changed while the worker was busy, so
 * stale recommendations never overwrite current state.
 */
export function useQueries(
  editor: VillageEditor,
  catalog: BuildingCatalog,
  rules: GameRules,
  ruleSet: RuleSet | undefined,
  analyzeAsync: AnalyzeAsync | undefined,
  pushLog: PushLog,
) {
  const [validation, setValidation] = useState<ValidationReport | null>(null);
  const [ai, setAi] = useState<AiReport | null>(null);
  const [aiLoading, setAiLoading] = useState(false);
  /** Bumped by every AI run and every reset; in-flight runs compare against it. */
  const aiGeneration = useRef(0);

  const runValidation = useCallback(() => {
    if (!ruleSet) {
      pushLog("info", "No rule set loaded");
      return;
    }
    const report = new ValidationEngine().validateAndRecord(
      editor.village,
      ruleSet,
      catalog,
      editor.events,
      rules,
    );
    setValidation(report);
    pushLog("info", `Validation: ${report.errors} errors, ${report.warnings} warnings`);
  }, [editor, ruleSet, catalog, rules, pushLog]);

  const runAi = useCallback(async () => {
    const applyReport = (report: AiReport): void => {
      setAi(report);
      pushLog("info", `AI: ${report.recommendations.length} recommendations`);
    };

    if (analyzeAsync) {
      // Off-thread: the heavy attack simulations don't block the UI.
      const generation = ++aiGeneration.current;
      const snapshot = editor.village.toSnapshot();
      const layoutKey = JSON.stringify(snapshot);
      const isCurrent = (): boolean =>
        generation === aiGeneration.current &&
        JSON.stringify(editor.village.toSnapshot()) === layoutKey;

      setAiLoading(true);
      pushLog("info", "Running AI analysis…");
      try {
        const report = await analyzeAsync({ snapshot, definitions: [...catalog.all()] });
        if (isCurrent()) applyReport(report);
        else pushLog("info", "AI: discarded a stale analysis");
      } catch (error) {
        if (isCurrent()) {
          pushLog("error", `AI failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      } finally {
        // Only the latest run owns the spinner; a newer run or reset manages it.
        if (generation === aiGeneration.current) setAiLoading(false);
      }
      return;
    }

    // Synchronous fallback (tests, non-worker hosts).
    applyReport(
      recommendImprovements(editor.village, catalog, { probeOptions: { maxSeconds: 45 }, rules }),
    );
  }, [editor, catalog, analyzeAsync, rules, pushLog]);

  const reset = useCallback(() => {
    aiGeneration.current++; // invalidate any in-flight analysis
    setValidation(null);
    setAi(null);
    setAiLoading(false);
  }, []);

  return {
    validation,
    ai,
    aiLoading,
    runValidation,
    runAi,
    reset,
  };
}
