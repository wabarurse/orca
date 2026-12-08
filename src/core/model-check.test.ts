import { describe, expect, spyOn, test } from "bun:test";
import { saveApiKey } from "../api/auth";
import { modelNameProblem, offersModel } from "../api/model";
import { clearCatalogLimits } from "../api/model/context-window";
import { ok, saveConfig } from "../config";
import { tempHome } from "../test/home";
import { createConversation, readConversation, saveConversation } from "./conversations";
import { resolveModel, someOf } from "./session";
import { checkModel, chooseModel, MODEL_REFUSED, modelListing } from "./settings";

describe("a model that is not a model", () => {
  const home = tempHome("model-check");

  function catalog(asked: string[]): { mockRestore: () => void } {
    return spyOn(globalThis, "fetch").mockImplementation(Object.assign(
      async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        const request = input instanceof Request ? new Request(input, init) : new Request(String(input), init);
        asked.push(request.url);
        if (request.url.startsWith("https://openrouter.ai/api/v1/models")) return Response.json({ data: [
          { id: "acme/fresh:free", supported_parameters: ["tools"] },
          { id: "acme/coder", context_length: 100000, supported_parameters: ["tools"] },
        ] });
        return new Response("unexpected", { status: 500 });
      }, { preconnect: fetch.preconnect },
    ));
  }

  test("a model name is refused by its shape: empty, an option, with spaces, or a command word", () => {
    for (const bad of ["", "--help", "--all", "-h", "list", "help", "two words"]) expect(modelNameProblem(bad)).not.toBeNull();
    for (const good of ["claude-opus-5-5", "gpt-6-luna", "acme/fresh:free", "ollama:qwen3:8b"]) expect(modelNameProblem(good)).toBeNull();
    expect(offersModel(["claude-opus-4-1-20250805"], "claude-opus-4-1")).toBe(true);
    expect(offersModel(["claude-opus-4-1-20250805"], "claude-opus-4")).toBe(false);
    expect(someOf([])).toBe("no models");
    expect(someOf(Array.from({ length: 14 }, (_, i) => `m${i}`))).toBe("m0, m1, m2, m3, m4, m5, m6, m7, m8, m9, m10, m11 and 2 more");
  });

  test("an option or a command word saved as the chat's model fails at once, names the model and the fix, and asks no provider", async () => {
    const asked: string[] = [];
    const mock = catalog(asked);
    try {
      const chat = await createConversation(home.path(), "saved");
      for (const model of ["list", "--help", "--all"]) {
        await saveConversation({ ...chat, model });
        const resolved = await resolveModel(chat.id, null, null);
        expect(resolved.ok).toBe(false);
        if (resolved.ok) continue;
        expect(resolved.error).toStartWith(`unknown model ${JSON.stringify(model)} saved for this chat: `);
        expect(resolved.error).toEndWith("Choose a model with /model (orca model <model>); orca model list shows the available ones.");
      }
      expect(asked).toEqual([]);
    } finally { mock.mockRestore(); }
  });

  test("a saved model the account does not offer fails with the models it offers, and choosing an offered one recovers the chat", async () => {
    const asked: string[] = [];
    const mock = catalog(asked);
    try {
      clearCatalogLimits();
      expect(await saveApiKey("openrouter", "work", "sk-or-test", async () => Response.json({ data: {} }), null)).toEqual(ok(null));
      await saveConfig({ openrouterAccount: "work" });
      const chat = await createConversation(home.path(), "offered");
      await saveConversation({ ...chat, model: "acme/retired" });
      const saved = await resolveModel(chat.id, null, null);
      expect(saved.ok ? "" : saved.error).toBe("unknown model \"acme/retired\" saved for this chat: openrouter:work offers acme/fresh:free, acme/coder. Choose a model with /model (orca model <model>); orca model list shows the available ones.");
      const own = await resolveModel(chat.id, "acme/gone", null);
      expect(own.ok ? "" : own.error).toStartWith("unknown model \"acme/gone\": openrouter:work offers acme/fresh:free, acme/coder.");
      expect((await resolveModel(chat.id, "acme/fresh:free", null)).ok).toBe(true);

      const broken = await readConversation(chat.id);
      if (broken === null) throw new Error("the chat is gone");
      for (const refused of ["--all", "list", "acme/gone"]) {
        const result = await chooseModel(broken, refused);
        expect(result.ok ? "" : result.error).toStartWith(`${MODEL_REFUSED}${JSON.stringify(refused)} `);
        expect((await readConversation(chat.id))?.model).toBe("acme/retired");
      }
      const listing = await modelListing(broken);
      expect(listing.ok ? listing.data : listing.error).toContain("openrouter:work: acme/fresh:free, acme/coder\n");
      expect(listing.ok ? listing.data : listing.error).toEndWith("the chat's model \"acme/retired\" is not one of these; orca model <model> switches");
      expect((await chooseModel(broken, "acme/coder")).ok).toBe(true);
      expect((await readConversation(chat.id))?.model).toBe("acme/coder");
      const fixed = await resolveModel(chat.id, null, null);
      expect(fixed.ok && fixed.data.model).toBe("acme/coder");
      expect(await checkModel("acme/coder")).toEqual(ok("acme/coder"));
    } finally { mock.mockRestore(); clearCatalogLimits(); }
  });

  test("when the account cannot list its models, the command refuses a model it cannot check while a request still goes out with the saved one", async () => {
    const mock = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async () => Response.json({ error: "offline" }, { status: 503 }), { preconnect: fetch.preconnect }));
    try {
      clearCatalogLimits();
      expect(await saveApiKey("openrouter", "work", "sk-or-test", async () => Response.json({ data: {} }), null)).toEqual(ok(null));
      await saveConfig({ openrouterAccount: "work" });
      const unchecked = await checkModel("acme/coder");
      expect(unchecked.ok ? "" : unchecked.error).toStartWith(`${MODEL_REFUSED}"acme/coder" could not be checked, openrouter:work did not list its models`);
      const chat = await createConversation(home.path(), "offline");
      await saveConversation({ ...chat, model: "acme/coder" });
      const resolved = await resolveModel(chat.id, null, null);
      expect(resolved.ok && resolved.data.model).toBe("acme/coder");
    } finally { mock.mockRestore(); clearCatalogLimits(); }
  });
});
