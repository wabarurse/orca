import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { tempHome } from "../test/home";
import { warmProvider } from "./account";
import { apiKeyPath } from "./auth/api-keys";

describe("warming the provider connection", () => {
  tempHome("warm");
  let spy: ReturnType<typeof spyOn<typeof fetch, "preconnect">> | undefined;
  afterEach(() => { spy?.mockRestore(); spy = undefined; });
  const warmed = async (model: string): Promise<string[]> => {
    const urls: string[] = [];
    spy = spyOn(fetch, "preconnect").mockImplementation((url) => { urls.push(String(url)); });
    await warmProvider(model);
    spy.mockRestore();
    return urls;
  };

  test("a Claude model opens a connection to the Anthropic API", async () => {
    expect(await warmed("claude-sonnet-5-5")).toEqual(["https://api.anthropic.com"]);
  });

  test("an OpenAI model on a subscription opens a connection to the Codex backend", async () => {
    expect(await warmed("gpt-6-astra")).toEqual(["https://chatgpt.com/backend-api/codex"]);
  });

  test("an OpenAI model on an API key opens a connection to api.openai.com", async () => {
    const file = apiKeyPath("openai", "default");
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify({ apiKey: "sk-test" }));
    expect(await warmed("gpt-6-astra")).toEqual(["https://api.openai.com/v1"]);
  });

  test("OpenRouter and Ollama models open nothing", async () => {
    expect(await warmed("vendor/model")).toEqual([]);
    expect(await warmed("ollama:qwen")).toEqual([]);
  });
});
