export const GL_CASE_NAMES = [
  "bar3D",
  "scatter3D",
  "surface",
  "line3D",
  "map3D",
  "globe",
  "lines3D-globe",
  "scatterGL",
  "linesGL",
  "flowGL",
  "graphGL",
] as const;

export type GlCaseName = (typeof GL_CASE_NAMES)[number];

export const CHART_WIDTH = 640;
export const CHART_HEIGHT = 480;

const xyz = [
  [0, 0, 1],
  [0, 1, 2],
  [1, 0, 3],
  [1, 1, 4],
];

const CARTESIAN_3D = {
  grid3D: {
    viewControl: { autoRotate: false },
    postEffect: { enable: false },
    temporalSuperSampling: { enable: false },
  },
  xAxis3D: { type: "value" },
  yAxis3D: { type: "value" },
  zAxis3D: { type: "value" },
};

const PLANAR_2D = {
  xAxis: { type: "value", min: 0, max: 2 },
  yAxis: { type: "value", min: 0, max: 2 },
};

export const ALPHA_MAP_NAME = "feas-alpha";

export const ALPHA_GEOJSON = {
  type: "FeatureCollection",
  features: [
    {
      type: "Feature",
      properties: { name: "Alpha" },
      geometry: {
        type: "Polygon",
        coordinates: [
          [
            [0, 0],
            [1, 0],
            [1, 1],
            [0, 1],
            [0, 0],
          ],
        ],
      },
    },
  ],
};

export interface GlCaseContext {
  globeTexture: unknown;
}

export function glCaseOption(
  name: GlCaseName,
  ctx: GlCaseContext,
): Record<string, unknown> {
  const base = { animation: false, backgroundColor: "#ffffff" };
  switch (name) {
    case "bar3D":
      return {
        ...base,
        ...CARTESIAN_3D,
        series: [
          { type: "bar3D", data: xyz, itemStyle: { color: "#ff0000" } },
        ],
      };
    case "scatter3D":
      return {
        ...base,
        ...CARTESIAN_3D,
        series: [
          { type: "scatter3D", data: xyz, itemStyle: { color: "#ff0000" } },
        ],
      };
    case "surface":
      return {
        ...base,
        ...CARTESIAN_3D,
        series: [
          {
            type: "surface",
            data: xyz,
            wireframe: { show: true, lineStyle: { color: "#ff0000" } },
            itemStyle: { color: "#ff0000" },
          },
        ],
      };
    case "line3D":
      return {
        ...base,
        ...CARTESIAN_3D,
        series: [
          {
            type: "line3D",
            data: xyz,
            lineStyle: { color: "#ff0000", width: 3 },
          },
        ],
      };
    case "map3D":
      return {
        ...base,
        series: [
          {
            type: "map3D",
            map: ALPHA_MAP_NAME,
            shading: "color",
            viewControl: { autoRotate: false },
            itemStyle: { color: "#ff0000" },
            data: [{ name: "Alpha", value: 2, height: 2 }],
          },
        ],
      };
    case "globe":
      return {
        ...base,
        globe: {
          baseTexture: ctx.globeTexture,
          shading: "color",
          viewControl: { autoRotate: false, alpha: 90 },
        },
      };
    case "lines3D-globe":
      return {
        ...base,
        globe: {
          baseTexture: ctx.globeTexture,
          shading: "color",
          viewControl: { autoRotate: false, alpha: 90 },
        },
        series: [
          {
            type: "lines3D",
            coordinateSystem: "globe",
            effect: { show: false },
            lineStyle: { width: 4, color: "#ff0000", opacity: 1 },
            data: [{ coords: [[0, 0, 10], [45, 30, 10], [90, 0, 10]] }],
          },
        ],
      };
    case "scatterGL":
      return {
        ...base,
        ...PLANAR_2D,
        series: [
          {
            type: "scatterGL",
            data: [
              [0.2, 0.2],
              [0.8, 1.2],
              [1.5, 0.5],
            ],
            symbolSize: 20,
            itemStyle: { color: "#ff0000" },
          },
        ],
      };
    case "linesGL":
      return {
        ...base,
        ...PLANAR_2D,
        series: [
          {
            type: "linesGL",
            coordinateSystem: "cartesian2d",
            polyline: true,
            data: [{ coords: [[0, 0], [1, 1], [2, 0]] }],
            progressive: 0,
            lineStyle: { width: 1, color: "#ff0000", opacity: 1 },
          },
        ],
      };
    case "flowGL":
      return {
        ...base,
        ...PLANAR_2D,
        series: [
          {
            type: "flowGL",
            coordinateSystem: "cartesian2d",
            data: [
              [0, 0, 1, 0],
              [0, 1, 1, 0],
              [1, 0, 1, 0],
              [1, 1, 1, 0],
            ],
            particleDensity: 16,
            particleSpeed: 1,
            itemStyle: { color: "#ff0000" },
          },
        ],
      };
    case "graphGL":
      return {
        ...base,
        series: [
          {
            type: "graphGL",
            layout: "none",
            data: [
              { name: "a", x: 0, y: 0 },
              { name: "b", x: 100, y: 0 },
              { name: "c", x: 50, y: 100 },
            ],
            links: [
              { source: 0, target: 1 },
              { source: 1, target: 2 },
              { source: 2, target: 0 },
            ],
            symbolSize: 20,
            itemStyle: { color: "#ff0000" },
            lineStyle: { color: "#ff0000", width: 3, opacity: 1 },
          },
        ],
      };
  }
}

export const CHORD_SSR_OPTION: Record<string, unknown> = {
  animation: false,
  backgroundColor: "#ffffff",
  series: [
    {
      type: "chord",
      data: [{ name: "a" }, { name: "b" }, { name: "c" }],
      links: [
        { source: "a", target: "b", value: 2 },
        { source: "b", target: "c", value: 3 },
        { source: "c", target: "a", value: 4 },
      ],
    },
  ],
};

export const MATRIX_SSR_OPTION: Record<string, unknown> = {
  animation: false,
  backgroundColor: "#ffffff",
  matrix: { x: { data: ["A", "B"] }, y: { data: ["X", "Y"] } },
  visualMap: { min: 0, max: 2, dimension: 2 },
  series: [
    {
      type: "heatmap",
      coordinateSystem: "matrix",
      data: [
        [0, 0, 1],
        [1, 1, 2],
      ],
    },
  ],
};
