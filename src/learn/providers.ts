import type { AiSource } from "../commands";

/** A service that a user can choose with an API key. */
export interface Provider {
  id: string;
  name: string;
  /** Not set for the Claude API, which has its own form, and for an address that the user types. */
  baseUrl?: string;
  /** The page of the service on which the user makes a key. */
  keyPage?: string;
}

export const CLAUDE = "anthropic";
export const CUSTOM = "custom";

/** All services except the Claude API speak the interface of OpenAI. */
export const PROVIDERS: Provider[] = [
  { id: CLAUDE, name: "Claude API", keyPage: "https://console.anthropic.com/settings/keys" },
  { id: "openai", name: "OpenAI", baseUrl: "https://api.openai.com/v1", keyPage: "https://platform.openai.com/api-keys" },
  {
    id: "google",
    name: "Google Gemini",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    keyPage: "https://aistudio.google.com/apikey",
  },
  {
    id: "deepseek",
    name: "DeepSeek",
    baseUrl: "https://api.deepseek.com",
    keyPage: "https://platform.deepseek.com/api_keys",
  },
  {
    id: "openrouter",
    name: "OpenRouter",
    baseUrl: "https://openrouter.ai/api/v1",
    keyPage: "https://openrouter.ai/settings/keys",
  },
  {
    id: "moonshot-cn",
    name: "Kimi (moonshot.cn)",
    baseUrl: "https://api.moonshot.cn/v1",
    keyPage: "https://platform.moonshot.cn/console/api-keys",
  },
  {
    id: "moonshot",
    name: "Kimi (moonshot.ai)",
    baseUrl: "https://api.moonshot.ai/v1",
    keyPage: "https://platform.kimi.ai/console/api-keys",
  },
  {
    id: "zhipu",
    name: "GLM (bigmodel.cn)",
    baseUrl: "https://open.bigmodel.cn/api/paas/v4",
    keyPage: "https://bigmodel.cn/usercenter/proj-mgmt/apikeys",
  },
  {
    id: "zai",
    name: "GLM (z.ai)",
    baseUrl: "https://api.z.ai/api/paas/v4",
    keyPage: "https://z.ai/manage-apikey/apikey-list",
  },
  {
    id: "siliconflow",
    name: "SiliconFlow",
    baseUrl: "https://api.siliconflow.cn/v1",
    keyPage: "https://cloud.siliconflow.cn/account/ak",
  },
];

export type ApiSource = Extract<AiSource, { type: "anthropic" | "openai" }>;

export const isApi = (source?: AiSource): source is ApiSource =>
  source?.type === "anthropic" || source?.type === "openai";

/** The service of a saved choice. An address that is not in the list belongs to `CUSTOM`. */
export function providerOf(source: ApiSource): string {
  if (source.type === "anthropic") return CLAUDE;
  return PROVIDERS.find((one) => one.baseUrl === source.baseUrl)?.id ?? CUSTOM;
}

export function apiName(source: ApiSource): string {
  const known = PROVIDERS.find((one) => one.id === providerOf(source));
  return known?.name ?? hostOf((source as { baseUrl: string }).baseUrl);
}

/** The core keeps one choice for each program and each server. */
export const slotOf = (source: AiSource) =>
  source.type === "openai" ? `openai ${originOf(source.baseUrl)}` : source.type;

/** The ID of a key in `ai.sources`. */
export const keyIdOf = (source: ApiSource) =>
  source.type === "anthropic" ? "ai.anthropic" : `ai.openai.${originOf(source.baseUrl)}`;

const hostOf = (address: string) => parse(address)?.hostname ?? address;
const originOf = (address: string) => parse(address)?.origin ?? address;

function parse(address: string): URL | undefined {
  try {
    return new URL(address);
  } catch {
    return undefined;
  }
}
