import { ConflictError } from "../notes/errors.js";

export function treeRules(
  systemNotes: readonly string[],
  systemPositions: readonly string[],
  trash: string,
) {
  return {
    assertNotSystemNote(id: string) {
      if (systemNotes.includes(id)) throw new ConflictError("System notes are protected");
    },
    assertNotSystemPlacement(id: string) {
      if (systemPositions.includes(id)) throw new ConflictError("System placements are protected");
    },
    assertCanUseAsNormalParent(id: string) {
      if (id === trash)
        throw new ConflictError("Move a note to the trash through the delete command");
    },
  };
}
