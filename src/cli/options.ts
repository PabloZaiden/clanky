export function parseOptionValue(
  args: readonly string[],
  index: number,
  name: string,
  inlineValue?: string,
): { value: string; nextIndex: number } {
  const value = inlineValue ?? args[index + 1];
  if (!value || value.startsWith("--")) {
    throw new Error(`${name} requires a value`);
  }
  return {
    value,
    nextIndex: inlineValue === undefined ? index + 1 : index,
  };
}

export function parseOptions(
  args: readonly string[],
  allowedOptions: readonly string[],
  optionLabel: string,
): { positionals: string[]; options: Record<string, string> } {
  const positionals: string[] = [];
  const options: Record<string, string> = {};
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (!arg) continue;
    if (!arg.startsWith("--")) {
      positionals.push(arg);
      continue;
    }
    const equalsIndex = arg.indexOf("=");
    const name = equalsIndex < 0 ? arg : arg.slice(0, equalsIndex);
    const inlineValue = equalsIndex < 0 ? undefined : arg.slice(equalsIndex + 1);
    if (!allowedOptions.includes(name)) {
      throw new Error(`Unknown ${optionLabel} option: ${name}`);
    }
    if (options[name] !== undefined) {
      throw new Error(`${name} may only be specified once`);
    }
    const parsed = parseOptionValue(args, index, name, inlineValue);
    options[name] = parsed.value;
    index = parsed.nextIndex;
  }
  return { positionals, options };
}
