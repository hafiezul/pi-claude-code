/** Whether an environment flag is set to something other than an explicit "off" value. */
export function envFlagEnabled(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase();
  return !!normalized && !["0", "false", "no", "off"].includes(normalized);
}

/** An on/off setting from `process.env`: unset or blank keeps `fallback`. */
export function settingOn(name: string, fallback: boolean): boolean {
  const value = process.env[name];
  return value === undefined || value.trim() === "" ? fallback : envFlagEnabled(value);
}
