import { describe, expect, it } from "vitest";
import { createTestCatalog, createTestIds } from "../testing/fixtures.js";
import { VillageEditor } from "./village-editor.js";

function makeEditor(): VillageEditor {
  return VillageEditor.forGridSize(44, createTestCatalog(), 8, createTestIds());
}

describe("VillageEditor commands", () => {
  it("adds a building and records a BuildingPlaced event", () => {
    const editor = makeEditor();
    const result = editor.addBuilding("cannon", { x: 10, y: 10 });
    expect(result.ok).toBe(true);
    expect(editor.village.buildingCount).toBe(1);
    expect(editor.events.all().map((e) => e.event.type)).toEqual(["BuildingPlaced"]);
  });

  it("returns an error result on overlap and records nothing", () => {
    const editor = makeEditor();
    editor.addBuilding("cannon", { x: 10, y: 10 });
    const overlap = editor.addBuilding("cannon", { x: 11, y: 11 });
    expect(overlap.ok).toBe(false);
    expect(editor.village.buildingCount).toBe(1);
    // Failed command left no trace in history or the event log.
    expect(editor.history.canUndo).toBe(true); // from the first, successful add
    expect(editor.events.length).toBe(1);
  });
});

describe("VillageEditor undo/redo", () => {
  it("undoes and redoes an add", () => {
    const editor = makeEditor();
    editor.addBuilding("cannon", { x: 10, y: 10 });
    expect(editor.village.buildingCount).toBe(1);

    expect(editor.undo()).toBe(true);
    expect(editor.village.buildingCount).toBe(0);

    expect(editor.redo()).toBe(true);
    expect(editor.village.buildingCount).toBe(1);
  });

  it("redo re-places a building with the same id (deterministic identity)", () => {
    const editor = makeEditor();
    const added = editor.addBuilding("cannon", { x: 10, y: 10 });
    const id = added.ok ? added.value : undefined;
    editor.undo();
    editor.redo();
    expect(editor.village.getBuilding(id!)).toBeDefined();
  });

  it("moving then undoing restores the original position", () => {
    const editor = makeEditor();
    const added = editor.addBuilding("cannon", { x: 10, y: 10 });
    const id = added.ok ? added.value : undefined;
    editor.moveBuilding(id!, { x: 20, y: 20 });
    expect(editor.village.getBuilding(id!)?.position).toEqual({ x: 20, y: 20 });
    editor.undo();
    expect(editor.village.getBuilding(id!)?.position).toEqual({ x: 10, y: 10 });
  });

  it("a new action after undo clears the redo stack", () => {
    const editor = makeEditor();
    editor.addBuilding("cannon", { x: 10, y: 10 });
    editor.undo();
    expect(editor.history.canRedo).toBe(true);
    editor.addBuilding("cannon", { x: 30, y: 30 });
    expect(editor.history.canRedo).toBe(false);
  });

  it("rotating and undoing restores rotation", () => {
    const editor = makeEditor();
    const added = editor.addBuilding("air_defense", { x: 10, y: 10 });
    const id = added.ok ? added.value : undefined;
    editor.rotateBuilding(id!, 90);
    expect(editor.village.getBuilding(id!)?.rotation).toBe(90);
    editor.undo();
    expect(editor.village.getBuilding(id!)?.rotation).toBe(0);
  });
});

describe("VillageEditor event log as a replayable timeline", () => {
  it("records the full sequence of edits in order", () => {
    const editor = makeEditor();
    const added = editor.addBuilding("cannon", { x: 10, y: 10 });
    const id = added.ok ? added.value : undefined;
    editor.moveBuilding(id!, { x: 12, y: 12 });
    editor.addWall({ x: 0, y: 0 });
    editor.undo(); // undo the wall

    expect(editor.events.all().map((e) => e.event.type)).toEqual([
      "BuildingPlaced",
      "BuildingMoved",
      "WallAdded",
      "WallRemoved", // undo appends the inverse fact
    ]);
    // Sequences are monotonic.
    expect(editor.events.all().map((e) => e.sequence)).toEqual([0, 1, 2, 3]);
  });
});

describe("VillageEditor batch operations", () => {
  it("moves several buildings as a single undoable gesture", () => {
    const editor = makeEditor();
    const a = editor.addBuilding("cannon", { x: 10, y: 10 });
    const b = editor.addBuilding("cannon", { x: 20, y: 20 });
    const idA = a.ok ? a.value : undefined;
    const idB = b.ok ? b.value : undefined;

    const moved = editor.moveBuildings([
      { id: idA!, to: { x: 12, y: 12 } },
      { id: idB!, to: { x: 22, y: 22 } },
    ]);
    expect(moved.ok).toBe(true);
    expect(editor.village.getBuilding(idA!)?.position).toEqual({ x: 12, y: 12 });
    expect(editor.village.getBuilding(idB!)?.position).toEqual({ x: 22, y: 22 });

    // One undo reverts the whole gesture.
    editor.undo();
    expect(editor.village.getBuilding(idA!)?.position).toEqual({ x: 10, y: 10 });
    expect(editor.village.getBuilding(idB!)?.position).toEqual({ x: 20, y: 20 });

    // One redo re-applies it deterministically.
    editor.redo();
    expect(editor.village.getBuilding(idA!)?.position).toEqual({ x: 12, y: 12 });
    expect(editor.village.getBuilding(idB!)?.position).toEqual({ x: 22, y: 22 });
  });

  it("rolls back the whole batch when one move fails (atomic)", () => {
    const editor = makeEditor();
    const a = editor.addBuilding("cannon", { x: 10, y: 10 });
    const b = editor.addBuilding("cannon", { x: 20, y: 20 });
    const idA = a.ok ? a.value : undefined;
    const idB = b.ok ? b.value : undefined;

    // A moves to (30,30) first; the second move sends B onto A's *new* tile,
    // so it collides. The batch must abort and roll A back, not half-apply.
    const moved = editor.moveBuildings([
      { id: idA!, to: { x: 30, y: 30 } },
      { id: idB!, to: { x: 30, y: 30 } },
    ]);
    expect(moved.ok).toBe(false);
    expect(editor.village.getBuilding(idA!)?.position).toEqual({ x: 10, y: 10 });
    expect(editor.village.getBuilding(idB!)?.position).toEqual({ x: 20, y: 20 });
    // A rolled-back batch leaves nothing on the undo stack.
    expect(editor.history.undoLabel).toBe("Add building");
  });

  it("deletes a mixed building + wall selection in one undoable step", () => {
    const editor = makeEditor();
    const a = editor.addBuilding("cannon", { x: 10, y: 10 });
    const idA = a.ok ? a.value : undefined;
    editor.addWall({ x: 0, y: 0 });
    const wallId = editor.village.listWalls()[0]?.id;

    const removed = editor.removeEntities([idA!], [wallId!]);
    expect(removed.ok).toBe(true);
    expect(editor.village.buildingCount).toBe(0);
    expect(editor.village.wallCount).toBe(0);

    // A single undo restores both.
    editor.undo();
    expect(editor.village.buildingCount).toBe(1);
    expect(editor.village.wallCount).toBe(1);
  });

  it("moves a wall preserving its id, reversibly", () => {
    const editor = makeEditor();
    editor.addWall({ x: 5, y: 5 });
    const wallId = editor.village.listWalls()[0]?.id;

    const moved = editor.moveWall(wallId!, { x: 8, y: 8 });
    expect(moved.ok).toBe(true);
    // Same id, new position (identity preserved — not a remove+add).
    expect(editor.village.getWall(wallId!)?.position).toEqual({ x: 8, y: 8 });

    editor.undo();
    expect(editor.village.getWall(wallId!)?.position).toEqual({ x: 5, y: 5 });
    editor.redo();
    expect(editor.village.getWall(wallId!)?.position).toEqual({ x: 8, y: 8 });
  });

  it("surfaces an error Result on an illegal wall move and records nothing", () => {
    const editor = makeEditor();
    editor.addBuilding("cannon", { x: 10, y: 10 }); // occupies (10,10)…
    editor.addWall({ x: 0, y: 0 });
    const wallId = editor.village.listWalls()[0]?.id;

    const moved = editor.moveWall(wallId!, { x: 10, y: 10 }); // onto the cannon
    expect(moved.ok).toBe(false);
    expect(editor.village.getWall(wallId!)?.position).toEqual({ x: 0, y: 0 });
    // The failed command is not on the history.
    expect(editor.history.undoLabel).toBe("Add wall");
  });

  it("moves a mixed building + wall selection in one atomic, undoable step", () => {
    const editor = makeEditor();
    const a = editor.addBuilding("cannon", { x: 10, y: 10 });
    const idA = a.ok ? a.value : undefined;
    editor.addWall({ x: 0, y: 0 });
    const wallId = editor.village.listWalls()[0]?.id;

    const moved = editor.moveEntities(
      [{ id: idA!, to: { x: 12, y: 12 } }],
      [{ id: wallId!, to: { x: 1, y: 1 } }],
    );
    expect(moved.ok).toBe(true);
    expect(editor.village.getBuilding(idA!)?.position).toEqual({ x: 12, y: 12 });
    expect(editor.village.getWall(wallId!)?.position).toEqual({ x: 1, y: 1 });

    // One undo reverts both the building and the wall.
    editor.undo();
    expect(editor.village.getBuilding(idA!)?.position).toEqual({ x: 10, y: 10 });
    expect(editor.village.getWall(wallId!)?.position).toEqual({ x: 0, y: 0 });
  });
});

describe("VillageEditor atomic selection moves", () => {
  function ids(editor: VillageEditor) {
    return {
      buildings: editor.village.listBuildings().map((b) => b.id),
      walls: editor.village.listWalls().map((w) => w.id),
    };
  }

  it("translates adjacent buildings that overlap each other's old position", () => {
    const editor = makeEditor();
    editor.addBuilding("cannon", { x: 10, y: 10 });
    editor.addBuilding("cannon", { x: 13, y: 10 }); // touching, to the right
    const [a, b] = ids(editor).buildings;

    // Shift right by 3: A lands exactly where B currently is.
    const moved = editor.moveBuildings([
      { id: a!, to: { x: 13, y: 10 } },
      { id: b!, to: { x: 16, y: 10 } },
    ]);
    expect(moved.ok).toBe(true);
    expect(editor.village.getBuilding(a!)?.position).toEqual({ x: 13, y: 10 });
    expect(editor.village.getBuilding(b!)?.position).toEqual({ x: 16, y: 10 });
    expect(editor.history.undoLabel).toBe("Move buildings");

    editor.undo();
    expect(editor.village.getBuilding(a!)?.position).toEqual({ x: 10, y: 10 });
    expect(editor.village.getBuilding(b!)?.position).toEqual({ x: 13, y: 10 });
    expect(editor.village.occupantAt({ x: 15, y: 10 })).toBe(b);

    editor.redo();
    expect(editor.village.getBuilding(a!)?.position).toEqual({ x: 13, y: 10 });
    expect(editor.village.getBuilding(b!)?.position).toEqual({ x: 16, y: 10 });
  });

  it("translates a contiguous wall line along its own axis", () => {
    const editor = makeEditor();
    for (let x = 0; x < 4; x++) editor.addWall({ x, y: 0 });
    const walls = ids(editor).walls;

    const moved = editor.moveEntities(
      [],
      walls.map((id, i) => ({ id, to: { x: i + 1, y: 0 } })),
    );
    expect(moved.ok).toBe(true);
    expect(editor.village.occupantAt({ x: 0, y: 0 })).toBeUndefined();
    expect(editor.village.occupantAt({ x: 4, y: 0 })).toBe(walls[3]);

    editor.undo();
    walls.forEach((id, i) => expect(editor.village.getWall(id)?.position).toEqual({ x: i, y: 0 }));
    editor.redo();
    walls.forEach((id, i) =>
      expect(editor.village.getWall(id)?.position).toEqual({ x: i + 1, y: 0 }),
    );
  });

  it("moves a mixed selection where a building enters a selected wall's old tile", () => {
    const editor = makeEditor();
    editor.addWall({ x: 9, y: 10 }); // immediately left of the cannon
    editor.addBuilding("cannon", { x: 10, y: 10 });
    const [wall] = ids(editor).walls;
    const [cannon] = ids(editor).buildings;

    const moved = editor.moveEntities(
      [{ id: cannon!, to: { x: 9, y: 10 } }],
      [{ id: wall!, to: { x: 8, y: 10 } }],
    );
    expect(moved.ok).toBe(true);
    expect(editor.village.occupantAt({ x: 9, y: 10 })).toBe(cannon);
    expect(editor.village.occupantAt({ x: 8, y: 10 })).toBe(wall);
    expect(editor.village.occupantAt({ x: 12, y: 10 })).toBeUndefined();

    editor.undo();
    expect(editor.village.occupantAt({ x: 9, y: 10 })).toBe(wall);
    expect(editor.village.occupantAt({ x: 12, y: 10 })).toBe(cannon);
  });

  it("rolls back entirely when any destination hits an unselected entity", () => {
    const editor = makeEditor();
    editor.addBuilding("cannon", { x: 10, y: 10 });
    editor.addBuilding("cannon", { x: 13, y: 10 });
    editor.addWall({ x: 0, y: 0 });
    const [a, b] = ids(editor).buildings;
    const [wall] = ids(editor).walls;
    const before = editor.toSnapshot();
    const eventsBefore = editor.events.length;

    // A and the wall have valid destinations, but B goes off-grid, so the
    // whole selection must stay put.
    const moved = editor.moveEntities(
      [
        { id: a!, to: { x: 13, y: 10 } },
        { id: b!, to: { x: 43, y: 10 } },
      ],
      [{ id: wall!, to: { x: 1, y: 0 } }],
    );
    expect(moved.ok).toBe(false);
    expect(editor.toSnapshot()).toEqual(before);
    expect(editor.events.length).toBe(eventsBefore);
    expect(editor.history.undoLabel).toBe("Add wall");

    // Moving only A onto B (unselected) is an overlap.
    const overlap = editor.moveBuildings([{ id: a!, to: { x: 12, y: 10 } }]);
    expect(overlap.ok).toBe(false);
    if (!overlap.ok) expect(overlap.error.kind).toBe("OVERLAP");
    expect(editor.toSnapshot()).toEqual(before);
  });
});

describe("CommandStack history entries", () => {
  it("projects applied and undone commands as labels", () => {
    const editor = makeEditor();
    editor.addBuilding("cannon", { x: 10, y: 10 });
    editor.addWall({ x: 0, y: 0 });

    // Two applied commands, oldest → newest; nothing to redo yet.
    expect(editor.history.entries).toEqual({
      undo: ["Add building", "Add wall"],
      redo: [],
    });

    editor.undo();
    // The undone command moves to redo (next-to-redo first).
    expect(editor.history.entries).toEqual({
      undo: ["Add building"],
      redo: ["Add wall"],
    });
  });
});

describe("VillageEditor persistence", () => {
  it("does not regenerate ids already present in a loaded snapshot", () => {
    // Default production id source, as in the web app's autosave restore.
    const original = VillageEditor.forGridSize(44, createTestCatalog(), 8);
    original.addBuilding("cannon", { x: 10, y: 10 });
    original.addWall({ x: 0, y: 0 });
    const snapshot = original.toSnapshot();

    const restored = VillageEditor.forGridSize(44, createTestCatalog(), 8);
    expect(restored.load(snapshot).ok).toBe(true);

    const added = restored.addBuilding("cannon", { x: 20, y: 20 });
    expect(added.ok).toBe(true);
    const wall = restored.addWall({ x: 1, y: 0 });
    expect(wall.ok).toBe(true);
    const all = [
      ...restored.village.listBuildings().map((b) => b.id),
      ...restored.village.listWalls().map((w) => w.id),
    ];
    expect(new Set(all).size).toBe(4);

    // Undo/redo of the new add keeps its id stable.
    const id = added.ok ? added.value : undefined;
    restored.undo();
    restored.undo();
    restored.redo();
    expect(restored.village.getBuilding(id!)).toBeDefined();
  });

  it("saves and loads a snapshot", () => {
    const editor = makeEditor();
    editor.addBuilding("cannon", { x: 10, y: 10 });
    editor.addWall({ x: 0, y: 0 });
    const snapshot = editor.toSnapshot();

    const fresh = makeEditor();
    const loaded = fresh.load(snapshot);
    expect(loaded.ok).toBe(true);
    expect(fresh.village.buildingCount).toBe(1);
    expect(fresh.village.wallCount).toBe(1);
    expect(fresh.events.all().map((e) => e.event.type)).toEqual(["LayoutLoaded"]);
    // Loading resets history.
    expect(fresh.history.canUndo).toBe(false);
  });
});
