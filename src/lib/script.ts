import type { ScriptMode } from "../types";

export type ScriptConverter = (text: string) => string;

let simplifiedConverter: Promise<ScriptConverter> | null = null;
let traditionalConverter: Promise<ScriptConverter> | null = null;

async function loadConverter(mode: Exclude<ScriptMode, "keep">): Promise<ScriptConverter> {
  if (mode === "simplified") {
    simplifiedConverter ??= import("opencc-js/t2cn").then((module) =>
      module.default.Converter({ from: "t", to: "cn" }),
    );
    return simplifiedConverter;
  }
  traditionalConverter ??= import("opencc-js/cn2t").then((module) =>
    module.default.Converter({ from: "cn", to: "tw" }),
  );
  return traditionalConverter;
}

export async function createScriptConverter(mode: ScriptMode): Promise<ScriptConverter> {
  if (mode === "keep") return (text) => text;
  const convert = await loadConverter(mode);
  return (text) => text ? convert(text) : text;
}

export function convertedLanguage(language: string, mode: ScriptMode): string {
  if (!language.startsWith("zh")) return language;
  if (mode === "simplified") return "zh-CN";
  if (mode === "traditional") return "zh-TW";
  return language;
}
