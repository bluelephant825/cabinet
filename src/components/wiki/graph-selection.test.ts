import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  normalizeBox,
  pointInPolygon,
  selectNodesInBox,
  selectNodesInLasso,
} from "./graph-selection";

describe("graph-selection geometry", () => {
  const nodes = [
    { id: "a", x: 10, y: 10 },
    { id: "b", x: 50, y: 50 },
    { id: "c", x: 90, y: 20 },
    { id: "d", x: 150, y: 150 },
    { id: "e", x: 50, y: 15 },
  ];

  it("selects nodes inside a box dragged in any direction", () => {
    const fwd = selectNodesInBox(nodes, { x: 0, y: 0 }, { x: 60, y: 60 });
    assert.deepEqual(fwd, ["a", "b", "e"]);

    // Dragged bottom-right to top-left
    const rev = selectNodesInBox(nodes, { x: 60, y: 60 }, { x: 0, y: 0 });
    assert.deepEqual(rev, ["a", "b", "e"]);
    assert.deepEqual(normalizeBox({ x: 60, y: 60 }, { x: 0, y: 0 }), {
      minX: 0,
      minY: 0,
      maxX: 60,
      maxY: 60,
    });
  });

  it("ignores degenerate click-sized boxes", () => {
    assert.deepEqual(selectNodesInBox(nodes, { x: 10, y: 10 }, { x: 11, y: 11 }), []);
  });

  it("selects nodes inside a concave C-shaped lasso polygon", () => {
    // Concave U/C polygon enclosing (10,10) and (90,20) while excluding (50,15) in the notch
    const concave = [
      { x: 0, y: 0 },
      { x: 30, y: 0 },
      { x: 30, y: 30 },
      { x: 70, y: 30 },
      { x: 70, y: 0 },
      { x: 110, y: 0 },
      { x: 110, y: 70 },
      { x: 0, y: 70 },
    ];
    assert.equal(pointInPolygon({ x: 50, y: 15 }, concave), false);
    assert.equal(pointInPolygon({ x: 50, y: 50 }, concave), true);
    assert.deepEqual(selectNodesInLasso(nodes, concave), ["a", "b", "c"]);
  });

  it("returns empty array for polygons with fewer than 3 points", () => {
    assert.deepEqual(
      selectNodesInLasso(nodes, [
        { x: 0, y: 0 },
        { x: 100, y: 100 },
      ]),
      [],
    );
  });
});
