/** True when running as the compiled `ring` binary rather than `bun src/cli/main.ts`. */
export const isCompiled = () => Bun.main.startsWith("/$bunfs/");

/** How to run this same ring: the compiled binary, or bun plus the script in development. */
export function selfCommand(): string[] {
  return isCompiled() ? [process.execPath] : [process.execPath, Bun.main];
}
