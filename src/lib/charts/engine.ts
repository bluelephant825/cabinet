import * as echarts from "echarts/core";
import {
  BarChart, BoxplotChart, CandlestickChart, ChordChart, CustomChart, EffectScatterChart,
  FunnelChart, GaugeChart, GraphChart, HeatmapChart, LineChart, LinesChart,
  MapChart, ParallelChart, PictorialBarChart, PieChart, RadarChart, SankeyChart,
  ScatterChart, SunburstChart, ThemeRiverChart, TreeChart, TreemapChart,
} from "echarts/charts";
import {
  AriaComponent, DataZoomComponent, DataZoomInsideComponent,
  DataZoomSliderComponent, GridComponent, LegendComponent, ParallelComponent,
  SingleAxisComponent, TitleComponent, TooltipComponent, VisualMapComponent,
  CalendarComponent, MatrixComponent, PolarComponent, GeoComponent, GraphicComponent,
  BrushComponent, ToolboxComponent,
} from "echarts/components";
import { LabelLayout, LegacyGridContainLabel } from "echarts/features";
import { SVGRenderer } from "echarts/renderers";

echarts.use([
  BarChart, LineChart, PieChart, ScatterChart, RadarChart, HeatmapChart,
  TreemapChart, MapChart, TreeChart, SunburstChart, CandlestickChart,
  BoxplotChart, GraphChart, LinesChart, ParallelChart, SankeyChart, ChordChart,
  FunnelChart, GaugeChart, PictorialBarChart, ThemeRiverChart, EffectScatterChart,
  CustomChart, CalendarComponent, MatrixComponent, PolarComponent, GeoComponent, GraphicComponent,
  BrushComponent, ToolboxComponent,
  GridComponent, TooltipComponent, LegendComponent, TitleComponent,
  DataZoomComponent, DataZoomInsideComponent, DataZoomSliderComponent,
  VisualMapComponent, AriaComponent, ParallelComponent, SingleAxisComponent,
  LabelLayout, LegacyGridContainLabel, SVGRenderer,
]);

export { echarts };
