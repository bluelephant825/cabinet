import * as echarts from "echarts/core";
import {
  BarChart, HeatmapChart, LineChart, MapChart, PieChart, RadarChart,
  ScatterChart, TreemapChart,
} from "echarts/charts";
import {
  AriaComponent, DataZoomComponent, DataZoomInsideComponent,
  DataZoomSliderComponent, GridComponent, LegendComponent, TitleComponent,
  TooltipComponent, VisualMapComponent,
} from "echarts/components";
import { LabelLayout, LegacyGridContainLabel } from "echarts/features";
import { SVGRenderer } from "echarts/renderers";

echarts.use([
  BarChart, LineChart, PieChart, ScatterChart, RadarChart, HeatmapChart,
  TreemapChart, MapChart,
  GridComponent, TooltipComponent, LegendComponent, TitleComponent,
  DataZoomComponent, DataZoomInsideComponent, DataZoomSliderComponent,
  VisualMapComponent, AriaComponent,
  LabelLayout, LegacyGridContainLabel, SVGRenderer,
]);

export { echarts };
