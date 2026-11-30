import type { GridVec } from "@clash/shared";
import { err, ok, type Result } from "@clash/shared";
import type { BuildingCatalog } from "./building-definition.js";
import type { BuildingId, BuildingInstance } from "./building.js";
import type { EngineError } from "./errors.js";
import { computeFootprint, type Footprint } from "./footprint.js";
import { Grid } from "./grid.js";
import type { Rotation } from "./rotation.js";
import { TileOccupancyIndex } from "./spatial-index.js";
import type { WallId, WallSegment } from "./wall.js";

/** Serializable snapshot of a village, used for persistence and event replay. */
export interface VillageSnapshot {
  readonly grid: { readonly width: number; readonly height: number };
  /** Progression tier (generic; e.g. Town Hall level in Clash of Clans). */
  readonly tier: number;
  readonly buildings: ReadonlyArray<BuildingInstance>;
  readonly walls: ReadonlyArray<WallSegment>;
}

/**
 * Aggregate root for a village layout. It is the single guardian of spatial
 * integrity: every building/wall it holds is in-bounds and non-overlapping,
 * enforced on each mutation. Mutations return `Result` — expected conflicts
 * (overlap, out of bounds) are values, not exceptions.
 *
 * The aggregate is deliberately behaviour-only about *space*. Game rules
 * (counts, unlock tiers, required buildings) live in the rules/validation
 * packages so this stays reusable across progression tiers and other games.
 */
export class Village {
  readonly grid: Grid;
  #tier: number;
  readonly #catalog: BuildingCatalog;
  readonly #buildings = new Map<BuildingId, BuildingInstance>();
  readonly #walls = new Map<WallId, WallSegment>();
  readonly #index = new TileOccupancyIndex();

  constructor(grid: Grid, catalog: BuildingCatalog, tier = 1) {
    this.grid = grid;
    this.#catalog = catalog;
    this.#tier = tier;
  }

  get tier(): number {
    return this.#tier;
  }

  setTier(tier: number): void {
    this.#tier = tier;
  }

  // --- Read queries -------------------------------------------------------

  getBuilding(id: BuildingId): BuildingInstance | undefined {
    return this.#buildings.get(id);
  }

  getWall(id: WallId): WallSegment | undefined {
    return this.#walls.get(id);
  }

  listBuildings(): ReadonlyArray<BuildingInstance> {
    return [...this.#buildings.values()];
  }

  listWalls(): ReadonlyArray<WallSegment> {
    return [...this.#walls.values()];
  }

  get buildingCount(): number {
    return this.#buildings.size;
  }

  get wallCount(): number {
    return this.#walls.size;
  }

  /** Id of whatever occupies a tile (building or wall), if anything. */
  occupantAt(pos: GridVec): string | undefined {
    return this.#index.occupantAt(pos);
  }

  /** Footprint of a placed building. Throws only on a missing definition (a bug). */
  footprintOf(instance: BuildingInstance): Footprint {
    const def = this.#catalog.get(instance.definitionId);
    if (!def) {
      throw new Error(`Definition "${instance.definitionId}" vanished from catalog`);
    }
    return computeFootprint(def, instance.position, instance.rotation);
  }

  // --- Building mutations -------------------------------------------------

  placeBuilding(instance: BuildingInstance): Result<BuildingInstance, EngineError> {
    if (this.#buildings.has(instance.id)) {
      return err({ kind: "DUPLICATE_ID", id: instance.id });
    }
    const def = this.#catalog.get(instance.definitionId);
    if (!def) {
      return err({ kind: "UNKNOWN_DEFINITION", definitionId: instance.definitionId });
    }
    const footprint = computeFootprint(def, instance.position, instance.rotation);
    if (!this.#fitsGrid(footprint)) {
      return err({ kind: "OUT_OF_BOUNDS", bounds: footprint.bounds });
    }
    const conflicts = this.#conflictingCells(footprint.cells);
    if (conflicts.length > 0) {
      return err({ kind: "OVERLAP", cells: conflicts });
    }
    this.#buildings.set(instance.id, instance);
    this.#index.occupy(instance.id, footprint.cells);
    return ok(instance);
  }

  /** Move and/or rotate a building. Validates the new footprint atomically. */
  transformBuilding(
    id: BuildingId,
    position: GridVec,
    rotation: Rotation,
  ): Result<BuildingInstance, EngineError> {
    const current = this.#buildings.get(id);
    if (!current) return err({ kind: "NOT_FOUND", id });

    const def = this.#catalog.get(current.definitionId);
    if (!def) {
      return err({ kind: "UNKNOWN_DEFINITION", definitionId: current.definitionId });
    }

    const nextFootprint = computeFootprint(def, position, rotation);
    if (!this.#fitsGrid(nextFootprint)) {
      return err({ kind: "OUT_OF_BOUNDS", bounds: nextFootprint.bounds });
    }
    const conflicts = this.#conflictingCells(nextFootprint.cells, id);
    if (conflicts.length > 0) {
      return err({ kind: "OVERLAP", cells: conflicts });
    }

    const previousFootprint = computeFootprint(def, current.position, current.rotation);
    this.#index.release(previousFootprint.cells);
    this.#index.occupy(id, nextFootprint.cells);
    const next: BuildingInstance = { ...current, position, rotation };
    this.#buildings.set(id, next);
    return ok(next);
  }

  removeBuilding(id: BuildingId): Result<BuildingInstance, EngineError> {
    const current = this.#buildings.get(id);
    if (!current) return err({ kind: "NOT_FOUND", id });
    const footprint = this.footprintOf(current);
    this.#index.release(footprint.cells);
    this.#buildings.delete(id);
    return ok(current);
  }

  /**
   * Move a set of buildings and walls together, validated against the *final*
   * occupancy: destinations may land on tiles the selection itself vacates,
   * but must not hit any unselected occupant, leave the grid, or overlap each
   * other. Either every entity moves or nothing changes. Rotations are kept.
   * If an id appears more than once, its last destination wins.
   */
  moveEntities(
    buildingMoves: ReadonlyArray<{ readonly id: BuildingId; readonly to: GridVec }>,
    wallMoves: ReadonlyArray<{ readonly id: WallId; readonly to: GridVec }>,
  ): Result<void, EngineError> {
    interface Plan {
      readonly from: ReadonlyArray<GridVec>;
      readonly to: ReadonlyArray<GridVec>;
      readonly commit: () => void;
    }
    const plans = new Map<string, Plan>();

    for (const { id, to } of buildingMoves) {
      const current = this.#buildings.get(id);
      if (!current) return err({ kind: "NOT_FOUND", id });
      const def = this.#catalog.get(current.definitionId);
      if (!def) return err({ kind: "UNKNOWN_DEFINITION", definitionId: current.definitionId });
      const next = computeFootprint(def, to, current.rotation);
      if (!this.#fitsGrid(next)) {
        return err({ kind: "OUT_OF_BOUNDS", bounds: next.bounds });
      }
      plans.set(id, {
        from: computeFootprint(def, current.position, current.rotation).cells,
        to: next.cells,
        commit: () => this.#buildings.set(id, { ...current, position: to }),
      });
    }
    for (const { id, to } of wallMoves) {
      const current = this.#walls.get(id);
      if (!current) return err({ kind: "NOT_FOUND", id });
      if (!this.grid.containsTile(to)) {
        return err({ kind: "OUT_OF_BOUNDS", bounds: { x: to.x, y: to.y, width: 1, height: 1 } });
      }
      plans.set(id, {
        from: [current.position],
        to: [to],
        commit: () => this.#walls.set(id, { ...current, position: to }),
      });
    }

    // Validate every destination against unselected occupants and each other.
    const claimed = new Map<string, string>();
    const conflicts: GridVec[] = [];
    for (const [id, plan] of plans) {
      for (const cell of plan.to) {
        const occupant = this.#index.occupantAt(cell);
        const key = TileOccupancyIndex.key(cell.x, cell.y);
        const claimant = claimed.get(key);
        if ((occupant !== undefined && !plans.has(occupant)) || (claimant && claimant !== id)) {
          conflicts.push(cell);
        }
        claimed.set(key, id);
      }
    }
    if (conflicts.length > 0) return err({ kind: "OVERLAP", cells: conflicts });

    // Commit: vacate every old footprint first, then occupy the new ones.
    for (const plan of plans.values()) this.#index.release(plan.from);
    for (const [id, plan] of plans) {
      this.#index.occupy(id, plan.to);
      plan.commit();
    }
    return ok(undefined);
  }

  // --- Wall mutations -----------------------------------------------------

  addWall(segment: WallSegment): Result<WallSegment, EngineError> {
    if (this.#walls.has(segment.id)) {
      return err({ kind: "DUPLICATE_ID", id: segment.id });
    }
    if (!this.grid.containsTile(segment.position)) {
      return err({
        kind: "OUT_OF_BOUNDS",
        bounds: { x: segment.position.x, y: segment.position.y, width: 1, height: 1 },
      });
    }
    const conflicts = this.#conflictingCells([segment.position]);
    if (conflicts.length > 0) {
      return err({ kind: "OVERLAP", cells: conflicts });
    }
    this.#walls.set(segment.id, segment);
    this.#index.occupy(segment.id, [segment.position]);
    return ok(segment);
  }

  /** Move a wall to a new tile, preserving its id. Validated atomically. */
  moveWall(id: WallId, position: GridVec): Result<WallSegment, EngineError> {
    const current = this.#walls.get(id);
    if (!current) return err({ kind: "NOT_FOUND", id });
    if (!this.grid.containsTile(position)) {
      return err({
        kind: "OUT_OF_BOUNDS",
        bounds: { x: position.x, y: position.y, width: 1, height: 1 },
      });
    }
    const conflicts = this.#conflictingCells([position], id);
    if (conflicts.length > 0) {
      return err({ kind: "OVERLAP", cells: conflicts });
    }
    this.#index.release([current.position]);
    this.#index.occupy(id, [position]);
    const next: WallSegment = { ...current, position };
    this.#walls.set(id, next);
    return ok(next);
  }

  removeWall(id: WallId): Result<WallSegment, EngineError> {
    const segment = this.#walls.get(id);
    if (!segment) return err({ kind: "NOT_FOUND", id });
    this.#index.release([segment.position]);
    this.#walls.delete(id);
    return ok(segment);
  }

  // --- Serialization ------------------------------------------------------

  toSnapshot(): VillageSnapshot {
    return {
      grid: this.grid.toJSON(),
      tier: this.#tier,
      buildings: this.listBuildings(),
      walls: this.listWalls(),
    };
  }

  /**
   * Rebuild a village from a snapshot. Placement is re-validated so a
   * corrupt/incompatible save surfaces as an error rather than silent bad state.
   */
  static fromSnapshot(
    snapshot: VillageSnapshot,
    catalog: BuildingCatalog,
  ): Result<Village, EngineError> {
    const village = new Village(new Grid(snapshot.grid), catalog, snapshot.tier);
    for (const building of snapshot.buildings) {
      const placed = village.placeBuilding(building);
      if (!placed.ok) return placed;
    }
    for (const wall of snapshot.walls) {
      const added = village.addWall(wall);
      if (!added.ok) return added;
    }
    return ok(village);
  }

  // --- Internals ----------------------------------------------------------

  /**
   * Whether a footprint lies wholly on the grid. Checks the occupied cells as
   * well as the declared bounds, so a malformed custom hitbox (cells outside
   * its bounding box) can never index off-grid tiles.
   */
  #fitsGrid(footprint: Footprint): boolean {
    return (
      this.grid.containsRect(footprint.bounds) &&
      footprint.cells.every((cell) => this.grid.containsTile(cell))
    );
  }

  #conflictingCells(cells: ReadonlyArray<GridVec>, ignoreId?: string): GridVec[] {
    const conflicts: GridVec[] = [];
    for (const cell of cells) {
      const occupant = this.#index.occupantAt(cell);
      if (occupant !== undefined && occupant !== ignoreId) conflicts.push(cell);
    }
    return conflicts;
  }
}
