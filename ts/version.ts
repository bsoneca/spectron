// The tool's own version, and the releases of pronto and omnishell it embeds: those two are read from the specifiers this binary was built from, so it cannot
// report what it does not embed.
export const VERSION = "0.4.0";
/** The adapter protocol the tool speaks (docs of a later release; named here so `--version` says it). */
export const PROTOCOL = 1;

const tag = (specifier: string): string => /\/(v[0-9][^/]*)\/[^/]*$/.exec(import.meta.resolve(specifier))?.[1] ?? "?";

export const pins = () => ({ pronto: tag("pronto/mecha-reducer.ts"), omnishell: tag("omnishell/instrument.ts") });

export async function versionLine(): Promise<string> {
  const p = pins();
  return `spectron ${VERSION} (pronto ${p.pronto}, omnishell ${p.omnishell}, deno ${Deno.version.deno}, adapter protocol ${PROTOCOL})`;
}
