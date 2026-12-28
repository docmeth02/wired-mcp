const DESTRUCTIVE_LOWERING: Record<string, true> = {
  "history-time": true,
  "history-size": true,
  "connects-time": true,
  "picture-space": true,
  "news-limit": true,
};

function settingMagnitude(name: string, value: string): number | undefined {
  if (value === "unlimited") return Infinity;
  if (!/^\d+$/.test(value)) return undefined;
  if ((name === "picture-space" || name === "news-limit") && value === "0") return Infinity;
  return Number(value);
}

/** Settings whose change can delete stored data; compare against current values from SETTINGS. */
export function findDestructiveSettingChanges(
  changes: Record<string, string>,
  current: Record<string, string>,
): string[] {
  const destructive: string[] = [];
  for (const [name, newValue] of Object.entries(changes)) {
    const currentValue = current[name];
    if (currentValue === undefined) continue;
    if (name === "attachments") {
      if (newValue === "0" && currentValue !== "0") destructive.push(name);
      continue;
    }
    if (DESTRUCTIVE_LOWERING[name] !== true) continue;
    const oldMagnitude = settingMagnitude(name, currentValue);
    const newMagnitude = settingMagnitude(name, newValue);
    if (oldMagnitude === undefined || newMagnitude === undefined) continue;
    if (newMagnitude < oldMagnitude) destructive.push(name);
  }
  return destructive;
}
