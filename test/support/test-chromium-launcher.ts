import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

function quote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export async function createTestChromiumLauncher(
  testRoot: string,
  executable: string,
  platform: NodeJS.Platform = process.platform,
): Promise<string> {
  if (platform !== "darwin") return executable;
  const root = path.resolve(testRoot);
  const physicalRoot = await fs.realpath(root);
  const relative = path.relative(await fs.realpath(os.tmpdir()), physicalRoot);
  if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative) || !path.basename(root).startsWith("cabinet-")) {
    throw new Error("Mock-keychain launchers require a dedicated temporary Cabinet test directory");
  }
  const launcher = path.join(root, "test-chromium");
  await fs.writeFile(launcher, `#!/bin/sh
profile=
for arg in "$@"; do
  case "$arg" in
    --user-data-dir=*) profile="\${arg#--user-data-dir=}" ;;
    --remote-debugging-port|--remote-debugging-port=*) echo "Test Chromium requires the private debugging pipe" >&2; exit 2 ;;
  esac
done
case "$profile" in
  */../*|*/./*|*/..|*/.) echo "Invalid test profile path" >&2; exit 2 ;;
esac
case "$profile" in
  ${quote(root + "/")}*|${quote(physicalRoot + "/")}*) ;;
  *) echo "Refusing a non-test Chromium profile" >&2; exit 2 ;;
esac
exec ${quote(executable)} --use-mock-keychain "$@"
`, { mode: 0o700, flag: "wx" });
  return launcher;
}
