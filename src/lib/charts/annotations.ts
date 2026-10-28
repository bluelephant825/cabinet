import type { ChartAnnotation } from "./gallery-types";
import type { ChartRenderContext } from "./types";
import { chartTheme } from "./themes";

export function annotationGraphics(annotations: ChartAnnotation[], context: ChartRenderContext) {
  const fallback = chartTheme(context.theme).textColor;
  return annotations.flatMap<Record<string, unknown>>((annotation) => {
    const x = annotation.x * context.width, y = annotation.y * context.height;
    const color = "color" in annotation ? annotation.color ?? fallback : fallback;
    const common = { silent: true, z: 100 };
    if (annotation.type === "text") return [{
      ...common, type: "text", x, y,
      style: { text: annotation.text, fill: color, fontSize: annotation.size ?? 14, fontFamily: context.fontFamily },
    }];
    if (annotation.type === "richText") {
      let offset = 0;
      return annotation.spans.map((span) => {
        const size = span.size ?? 14;
        const result = {
          ...common, type: "text", x: x + offset, y,
          style: { text: span.text, fill: span.color ?? fallback, fontSize: size, fontFamily: context.fontFamily,
            fontWeight: span.bold ? "bold" : "normal", fontStyle: span.italic ? "italic" : "normal" },
        };
        offset += span.text.length * size * 0.65;
        return result;
      });
    }
    if (annotation.type === "circle") return [{
      ...common, type: "circle", shape: { cx: x, cy: y, r: annotation.radius * Math.min(context.width, context.height) },
      style: { stroke: color, fill: "transparent", lineWidth: 2 },
    }];
    if (annotation.type === "rect") return [{
      ...common, type: "rect", shape: { x, y, width: annotation.width * context.width, height: annotation.height * context.height },
      style: { stroke: color, fill: "transparent", lineWidth: 2 },
    }];
    return [{
      ...common, type: "line",
      shape: { x1: x, y1: y, x2: x + annotation.width * context.width, y2: y + annotation.height * context.height },
      style: { stroke: color, lineWidth: 2 },
    }];
  });
}
