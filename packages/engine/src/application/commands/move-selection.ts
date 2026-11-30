import type { GridVec, Result } from "@clash/shared";
import { invariant, ok } from "@clash/shared";
import type { BuildingId } from "../../domain/building.js";
import type { EngineError } from "../../domain/errors.js";
import type { WallId } from "../../domain/wall.js";
import type { Command, CommandContext } from "../command.js";

/** Destination of every entity in a selection move. */
export interface SelectionMoves {
  readonly buildings: ReadonlyArray<{ readonly id: BuildingId; readonly to: GridVec }>;
  readonly walls: ReadonlyArray<{ readonly id: WallId; readonly to: GridVec }>;
}

export interface MoveSelectionParams extends SelectionMoves {
  readonly label?: string;
}

/**
 * Move a mixed selection of buildings and walls as one atomic, undoable step.
 * Unlike a macro of single moves, the whole destination set is validated
 * against the occupancy that *excludes* the selection, so translating adjacent
 * selected entities (one moving onto a tile another vacates) succeeds.
 */
export class MoveSelectionCommand implements Command {
  readonly label: string;
  readonly #params: MoveSelectionParams;
  /** Origins captured on first execute — the undo target. */
  #from: SelectionMoves | undefined;

  constructor(params: MoveSelectionParams) {
    this.label = params.label ?? "Move selection";
    this.#params = params;
  }

  execute(ctx: CommandContext): Result<void, EngineError> {
    const { buildings, walls } = this.#params;
    // Capture origins before mutating (only on first run; redo reuses them).
    const from = this.#from ?? {
      buildings: buildings.map((m) => ({
        id: m.id,
        to: ctx.village.getBuilding(m.id)?.position ?? m.to,
      })),
      walls: walls.map((m) => ({ id: m.id, to: ctx.village.getWall(m.id)?.position ?? m.to })),
    };

    const moved = ctx.village.moveEntities(buildings, walls);
    if (!moved.ok) return moved;

    this.#from = from;
    this.#emit(ctx, from, this.#params);
    return ok(undefined);
  }

  undo(ctx: CommandContext): void {
    invariant(this.#from, "Cannot undo MoveSelectionCommand before execute");
    const reverted = ctx.village.moveEntities(this.#from.buildings, this.#from.walls);
    invariant(reverted.ok, "Undo of MoveSelectionCommand failed — inconsistent history");
    this.#emit(ctx, this.#params, this.#from);
  }

  #emit(ctx: CommandContext, from: SelectionMoves, to: SelectionMoves): void {
    from.buildings.forEach((b, i) => {
      const dest = to.buildings[i];
      if (dest) ctx.events.append({ type: "BuildingMoved", id: b.id, from: b.to, to: dest.to });
    });
    from.walls.forEach((w, i) => {
      const dest = to.walls[i];
      if (dest) ctx.events.append({ type: "WallMoved", id: w.id, from: w.to, to: dest.to });
    });
  }
}
