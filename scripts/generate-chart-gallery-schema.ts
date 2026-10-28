import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { CHART_OPTION_TYPES, CHART_TYPES } from "../src/lib/charts/catalog";
import { ANNOTATION_SHAPE, CAMERA_SHAPE, gallerySchemaDefinitions } from "../src/lib/charts/gallery-schema";
import { GALLERY_TYPES } from "../src/lib/charts/gallery-types";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const filename = path.join(root, "src/lib/charts/chart.schema.json");
const schema = JSON.parse(fs.readFileSync(filename, "utf8"));
Object.assign(schema.definitions, gallerySchemaDefinitions());
schema.definitions.base.properties.type.enum = CHART_TYPES;
schema.definitions.base.properties.annotations = ANNOTATION_SHAPE;
Object.assign(schema.definitions.options.properties, {
  coordinate: { enum: ["cartesian", "polar"] },
  camera: CAMERA_SHAPE,
  lineWidth: { type: "number", minimum: 1, maximum: 10 },
  brush: { type: "boolean" }, toolbox: { type: "boolean" },
});
for (const type of CHART_TYPES) {
  const definition = schema.definitions[`${type}Chart`];
  const body = definition.allOf[1];
  body.properties.options = {
    allOf: Object.entries(CHART_OPTION_TYPES)
      .filter(([, types]) => !types.includes(type))
      .map(([key]) => ({ not: { required: [key] } })),
  };
  if (type === "line" || type === "area") body.properties.options.allOf.push({ not: { required: ["smooth", "step"] } });
  if (type === "linesGL") body.properties.options.allOf.push({ properties: { lineWidth: { const: 1 } } });
}
for (const type of GALLERY_TYPES) {
  const ref = `#/definitions/${type}Chart`;
  if (!schema.oneOf.some((entry: { $ref: string }) => entry.$ref === ref)) schema.oneOf.push({ $ref: ref });
}
fs.writeFileSync(filename, `${JSON.stringify(schema, null, 2)}\n`);
