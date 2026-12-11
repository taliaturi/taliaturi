// Where the boxes of a diagram go: connected collections near each other, none overlapping.
// Deterministic, so that the same database draws the same way every time.

export interface LayoutNode {
  id: string;
  width: number;
  height: number;
}

export interface LayoutEdge {
  from: string;
  to: string;
}

export interface Point {
  x: number;
  y: number;
}

const GAP = 48;

// Top-left corners, by node id.
export function layout(nodes: LayoutNode[], edges: LayoutEdge[], iterations = 400): Record<string, Point> {
  if (nodes.length === 0) return {};

  // Start on a circle, the most connected first, so that they settle in the middle.
  const degree = new Map(nodes.map((node) => [node.id, 0]));
  for (const edge of edges) {
    if (edge.from === edge.to) continue;
    degree.set(edge.from, (degree.get(edge.from) ?? 0) + 1);
    degree.set(edge.to, (degree.get(edge.to) ?? 0) + 1);
  }
  const ordered = [...nodes].sort(
    (a, b) => (degree.get(b.id) ?? 0) - (degree.get(a.id) ?? 0) || a.id.localeCompare(b.id),
  );
  const average = nodes.reduce((sum, node) => sum + Math.max(node.width, node.height), 0) / nodes.length;
  const radius = Math.max(average, (nodes.length * (average + GAP)) / (2 * Math.PI));

  const centre = new Map<string, Point>(
    ordered.map((node, index) => {
      if (index === 0) return [node.id, { x: 0, y: 0 }];
      const angle = (2 * Math.PI * index) / (ordered.length - 1);
      return [node.id, { x: Math.cos(angle) * radius, y: Math.sin(angle) * radius }];
    }),
  );
  const size = new Map(nodes.map((node) => [node.id, node]));
  const links = edges.filter((edge) => edge.from !== edge.to && size.has(edge.from) && size.has(edge.to));
  const ideal = average + GAP * 2;

  for (let step = 0; step < iterations; step += 1) {
    const cooling = 1 - step / iterations;
    const force = new Map(nodes.map((node) => [node.id, { x: 0, y: 0 }]));

    // Every pair pushes apart.
    for (let i = 0; i < nodes.length; i += 1) {
      for (let j = i + 1; j < nodes.length; j += 1) {
        const a = centre.get(nodes[i].id)!;
        const b = centre.get(nodes[j].id)!;
        let dx = a.x - b.x;
        let dy = a.y - b.y;
        let distance = Math.hypot(dx, dy);
        if (distance < 1) {
          // Same place: apart along a fixed direction.
          dx = 1 + i;
          dy = 1 + j;
          distance = Math.hypot(dx, dy);
        }
        // Only near ones: far apart, they would push each other ever further.
        const push = distance > ideal * 2 ? 0 : (ideal * ideal) / distance;
        const fa = force.get(nodes[i].id)!;
        const fb = force.get(nodes[j].id)!;
        fa.x += (dx / distance) * push;
        fa.y += (dy / distance) * push;
        fb.x -= (dx / distance) * push;
        fb.y -= (dy / distance) * push;
      }
    }

    // Related collections pull together.
    for (const edge of links) {
      const a = centre.get(edge.from)!;
      const b = centre.get(edge.to)!;
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const distance = Math.max(Math.hypot(dx, dy), 1);
      const pull = (distance * distance) / ideal;
      const fa = force.get(edge.from)!;
      const fb = force.get(edge.to)!;
      fa.x += (dx / distance) * pull;
      fa.y += (dy / distance) * pull;
      fb.x -= (dx / distance) * pull;
      fb.y -= (dy / distance) * pull;
    }

    // A little towards the middle, so that separate groups don't drift away.
    for (const node of nodes) {
      const point = centre.get(node.id)!;
      const pushed = force.get(node.id)!;
      pushed.x -= point.x * 0.6;
      pushed.y -= point.y * 0.6;
      const length = Math.hypot(pushed.x, pushed.y);
      const limit = ideal * 0.5 * cooling + 1;
      if (length > 0) {
        point.x += (pushed.x / length) * Math.min(length, limit);
        point.y += (pushed.y / length) * Math.min(length, limit);
      }
    }
  }

  // Boxes are not points: push apart any that still overlap, with a gap between them.
  for (let pass = 0; pass < 200; pass += 1) {
    let moved = false;
    for (let i = 0; i < nodes.length; i += 1) {
      for (let j = i + 1; j < nodes.length; j += 1) {
        const a = centre.get(nodes[i].id)!;
        const b = centre.get(nodes[j].id)!;
        const overlapX = (nodes[i].width + nodes[j].width) / 2 + GAP / 2 - Math.abs(a.x - b.x);
        const overlapY = (nodes[i].height + nodes[j].height) / 2 + GAP / 2 - Math.abs(a.y - b.y);
        if (overlapX <= 0 || overlapY <= 0) continue;
        moved = true;
        // Along the axis that needs the shorter move.
        if (overlapX < overlapY) {
          const shift = (overlapX / 2) * (a.x < b.x || (a.x === b.x && i < j) ? -1 : 1);
          a.x += shift;
          b.x -= shift;
        } else {
          const shift = (overlapY / 2) * (a.y < b.y || (a.y === b.y && i < j) ? -1 : 1);
          a.y += shift;
          b.y -= shift;
        }
      }
    }
    if (!moved) break;
  }

  // From the top-left of the whole drawing.
  const left = Math.min(...nodes.map((node) => centre.get(node.id)!.x - node.width / 2));
  const top = Math.min(...nodes.map((node) => centre.get(node.id)!.y - node.height / 2));
  return Object.fromEntries(
    nodes.map((node) => {
      const point = centre.get(node.id)!;
      return [
        node.id,
        { x: Math.round(point.x - node.width / 2 - left + GAP), y: Math.round(point.y - node.height / 2 - top + GAP) },
      ];
    }),
  );
}

export const overlaps = (a: Point & { width: number; height: number }, b: Point & { width: number; height: number }) =>
  a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
