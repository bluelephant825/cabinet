import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
export function echartsGlShim(root) {
  return {
    name: "echarts-gl-deep-imports",
    setup(build) {
      build.onResolve({ filter: /^(echarts|zrender)\/lib\// }, (args) => {
        if (args.path.endsWith(".js")) return undefined;
        const slash = args.path.indexOf("/");
        const name = args.path.slice(0, slash);
        const packageRoot = path.dirname(require.resolve(`${name}/package.json`, { paths: [root] }));
        return { path: path.join(packageRoot, `${args.path.slice(slash + 1)}.js`) };
      });
    },
  };
}
