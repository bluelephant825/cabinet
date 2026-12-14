export interface Point2D {
  x: number;
  y: number;
}

export interface PositionedNode extends Point2D {
  id: string;
}

export interface BoxBounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export function normalizeBox(start: Point2D, end: Point2D): BoxBounds {
  return {
    minX: Math.min(start.x, end.x),
    minY: Math.min(start.y, end.y),
    maxX: Math.max(start.x, end.x),
    maxY: Math.max(start.y, end.y),
  };
}

export function pointInBox(pt: Point2D, box: BoxBounds): boolean {
  return pt.x >= box.minX && pt.x <= box.maxX && pt.y >= box.minY && pt.y <= box.maxY;
}

/**
 * Even-odd ray-casting point-in-polygon test supporting arbitrary concave polygons.
 */
export function pointInPolygon(pt: Point2D, polygon: readonly Point2D[]): boolean {
  if (polygon.length < 3) return false;
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const xi = polygon[i].x;
    const yi = polygon[i].y;
    const xj = polygon[j].x;
    const yj = polygon[j].y;

    const intersects =
      yi > pt.y !== yj > pt.y &&
      pt.x < ((xj - xi) * (pt.y - yi)) / (yj - yi) + xi;
    if (intersects) inside = !inside;
  }
  return inside;
}

export function selectNodesInBox(
  nodes: readonly PositionedNode[],
  start: Point2D,
  end: Point2D,
): string[] {
  const box = normalizeBox(start, end);
  if (box.maxX - box.minX < 2 && box.maxY - box.minY < 2) {
    return [];
  }
  const out: string[] = [];
  for (const node of nodes) {
    if (pointInBox(node, box)) out.push(node.id);
  }
  return out;
}

export function selectNodesInLasso(
  nodes: readonly PositionedNode[],
  polygon: readonly Point2D[],
): string[] {
  if (polygon.length < 3) return [];
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of polygon) {
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  const bbox: BoxBounds = { minX, minY, maxX, maxY };
  const out: string[] = [];
  for (const node of nodes) {
    if (pointInBox(node, bbox) && pointInPolygon(node, polygon)) {
      out.push(node.id);
    }
  }
  return out;
}
