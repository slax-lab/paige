import { expect, test } from "vitest";
import { newest } from "./models";

test("the menu has the newest version of each series", () => {
  const names = ["Opus 5.5", "Opus 5", "Opus 4.8", "Haiku 4.5", "GPT-6.3-Astra", "GPT-6-Astra", "GPT-6.1 Terra", "GPT-6.10-Sol", "GPT-6.2-Sol"];
  const models = names.map((name) => ({ id: name, name, isDefault: false, efforts: [] }));
  expect(newest(models).map((model) => model.name)).toEqual([
    "Opus 5.5",
    "Haiku 4.5",
    "GPT-6.3-Astra",
    "GPT-6.1 Terra",
    "GPT-6.10-Sol",
  ]);
});
