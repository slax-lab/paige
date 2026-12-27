import type { AiModel } from "../commands";

/** "GPT-6.1 Terra" is version 6.1 of "gpt terra". */
function split(name: string): { series: string; version: number[] } {
  const words = name.toLowerCase().split(/[\s-]+/);
  const isVersion = (word: string) => /^\d{1,3}(\.\d+)*$/.test(word);
  return {
    series: words.filter((word) => !isVersion(word)).join(" "),
    version: words.filter(isVersion).flatMap((word) => word.split(".").map(Number)),
  };
}

function isNewer(a: number[], b: number[]): boolean {
  for (let index = 0; index < Math.max(a.length, b.length); index++) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference) return difference > 0;
  }
  return false;
}

/** The newest version of each series, in the order of the list. */
export function newest(models: AiModel[]): AiModel[] {
  const all = models.map((model) => ({ model, ...split(model.name) }));
  return all
    .filter((one) => !all.some((other) => other.series === one.series && isNewer(other.version, one.version)))
    .map((one) => one.model);
}
