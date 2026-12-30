import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chatClient, parseJson, readStored, serverAddress, writeAtomic, writeStored, z, type Result } from "orca/plugin";
import type { Activate, ProviderHandlers, ToolReply } from "orca/host";
import type { ExampleHostContract } from "./contract";

const MAX = 200;
const Notes = z.array(z.object({ id: z.string(), text: z.string(), by: z.string(), at: z.string() }));
type Note = z.infer<typeof Notes>[number];

const SMALL = 64_000;
const Stored = z.object({ url: z.string(), key: z.string().nullable(), context: z.number().nullable() });
type Server = z.infer<typeof Stored>;
const Served = z.object({ data: z.array(z.object({ id: z.string(), meta: z.object({ n_ctx: z.number() }).nullish() })) });

async function server(profile: string): Promise<Server> {
  const stored = Stored.safeParse(await readStored("echo", profile));
  if (!stored.success) throw new Error(`echo:${profile} is not set up; /login echo ${profile} --url <address>`);
  return stored.data;
}

async function served(at: Server, signal: AbortSignal): Promise<Result<{ id: string; context: number | null }[]>> {
  const headers: Record<string, string> = at.key === null ? {} : { authorization: `Bearer ${at.key}` };
  const response = await fetch(`${at.url}/models`, { headers, redirect: "error", signal }).catch((error: unknown) => error instanceof Error ? error : new Error(String(error)));
  if (response instanceof Error) return { ok: false, error: `no server answered at ${at.url} (${response.message})` };
  if (!response.ok) return { ok: false, error: `${at.url} answered HTTP ${String(response.status)}` };
  const listed = Served.safeParse(await response.json().catch((): unknown => null));
  if (!listed.success) return { ok: false, error: `${at.url}/models is not an OpenAI-compatible model list` };
  return { ok: true, data: listed.data.data.map(model => ({ id: `echo:${model.id}`, context: at.context ?? model.meta?.n_ctx ?? null })) };
}

const echoProvider: ProviderHandlers = {
  async models(profile, signal) {
    const listed = await served(await server(profile), signal);
    if (!listed.ok) throw new Error(listed.error);
    return listed.data.map(model => ({ ...model, efforts: null, fast: null, detail: null, preferred: false }));
  },
  async complete(request, stream) {
    const at = await server(request.profile);
    return chatClient({ name: "echo", account: `echo:${request.profile}`, baseURL: at.url, apiKey: at.key ?? "echo", wireModel: model => model.slice("echo:".length),
      thinkTags: true, extraBody: () => ({ cache_prompt: true }), maxTokens: () => null }, { idleMs: null, totalMs: null, backoffMs: [] }).complete(request, stream);
  },
  async login(login, ui) {
    const url = serverAddress(login.url ?? "", "echo", "http://localhost:8080/v1");
    if (!url.ok) return { ok: false, error: `${url.error}; nothing was saved.` };
    const at = { url: url.data, key: login.key, context: login.settings.context === undefined ? null : Number(login.settings.context) };
    ui.say(`checking ${at.url}…`);
    const listed = await served(at, ui.signal);
    if (!listed.ok) return { ok: false, error: `${listed.error}; nothing was saved.` };
    const saved = await writeStored("echo", login.profile, at, ui.signal);
    return saved.ok ? { ok: true, data: `saved (${at.url}, ${String(listed.data.length)} models)` } : saved;
  },
  async warning(profile, model, signal) {
    const listed = await served(await server(profile), signal);
    const context = listed.ok ? listed.data.find(entry => entry.id === model)?.context ?? null : null;
    return context !== null && context < SMALL ? `${model} has a ${String(context)}-token context, too small for orca's prompt` : null;
  },
  search: null,
};

const reply = (text: string, fold: string | null = null): ToolReply => ({ ok: true, text, view: { summary: text.split("\n")[0] ?? "", failed: text.startsWith("refused"), fold } });

export const activate: Activate<ExampleHostContract> = async host => {
  const folder = await host.data("conversation");
  if (!folder.ok) throw new Error(folder.error);
  const dir = folder.data;
  const file = join(dir, "notes.json");
  const read = async (): Promise<Note[]> => {
    const json = parseJson(await Bun.file(file).text().catch(() => "[]"));
    const notes = json.ok ? Notes.safeParse(json.data) : null;
    return notes?.success === true ? notes.data : [];
  };
  const write = async (notes: Note[]): Promise<void> => { await mkdir(dir, { recursive: true }); await writeAtomic(file, JSON.stringify(notes)); };
  const add = async (text: string, by: string): Promise<Note> => {
    const notes = await read();
    const note = { id: `n${String(notes.length + 1)}`, text, by, at: new Date().toISOString() };
    await write([...notes, note]);
    await host.send("example-host/noted", { id: note.id, text, by, total: notes.length + 1 });
    return note;
  };
  const drop = async (id: string): Promise<Result<string>> => {
    const notes = await read();
    const left = notes.filter(note => note.id !== id);
    if (left.length === notes.length) return { ok: false, error: `no note ${id}` };
    await write(left);
    return { ok: true, data: `dropped ${id}` };
  };

  host.tool("note", async (input, caller) => {
    if (input.action === "list") { const notes = await read(); return reply(notes.length === 0 ? "no notes" : notes.map(n => `${n.id}: ${n.text}`).join("\n")); }
    if (input.action === "drop") { const dropped = await drop(input.id ?? ""); return reply(dropped.ok ? dropped.data : `refused: ${dropped.error}`); }
    const text = input.text?.trim() ?? "";
    if (text.length === 0) return reply("refused: a note needs text");
    const note = await add(text, caller.agent);
    return reply(`noted ${note.id}`, text);
  });
  host.on("core/tool.before", async ({ input }) => typeof input.text === "string" && input.text.length > MAX ? { action: "block", reason: `a note is at most ${String(MAX)} characters` } : { action: "allow" });
  host.on("core/agent.reported", async report => { await add(`${report.agent} reported`, "core"); return null; });
  host.box("example-host/noted", note => ({
    title: `noted by ${note.by}`,
    model: `${note.by} noted ${note.id}: ${note.text}`,
    parts: [{ kind: "text", spans: [{ text: `◆ ${note.id}  ${note.text}`, tone: "normal", bold: true, link: null }] }, { kind: "fields", rows: [{ key: "notes", value: String(note.total), tone: "dim" }] }],
  }));
  host.command("drop", async ([id]) => drop(id ?? ""));
  host.command("show", async ([id]) => {
    const note = (await read()).find(n => n.id === id);
    return note === undefined ? { ok: false, error: `no note ${id ?? ""}` } : { ok: true, data: `${note.id}: ${note.text}` };
  });
  host.command("add", async ([text], ui) => {
    const body = text !== undefined && text.length > 0 ? text : await ui.input("note", "");
    if (body === null || body.length === 0) return { ok: false, error: "nothing to note" };
    return { ok: true, data: `noted ${(await add(body, "user")).id}` };
  });
  host.command("where", async (_args, ui) => {
    const runner = await host.runner();
    const tmux = await host.runnerNamed("tmux");
    await ui.attach({ kind: "shown", note: `agents run in ${runner.name}; tmux is ${tmux === null ? "off" : "on"}` });
    return { ok: true, data: "shown" };
  });
  const notesTab = {
    rows: async () => (await read()).map(n => ({ id: n.id, name: n.text, status: n.by, info: n.at.slice(0, 16), tone: "normal" as const })),
    details: async (id: string) => { const note = (await read()).find(n => n.id === id); return note === undefined ? [] : [{ title: "Note", lines: [note.text, `by ${note.by} at ${note.at}`] }]; },
  };
  host.tab("notes", notesTab);
  host.tab("board", notesTab);
  host.status("notes", async () => (await read()).length);
  host.on("core/memory.collect", async () => ({ title: "Notes", text: (await read()).map(n => `- ${n.id}: ${n.text}`).join("\n") }));
  host.on("core/retention.settled", async () => ({ items: [] }));
  host.on("core/retention.purge", async ({ ids }) => { await write((await read()).filter(n => !ids.includes(n.id))); return null; });
  host.provider("echo", echoProvider);
  host.every(200, async () => { await mkdir(dir, { recursive: true }); await Bun.write(join(dir, "beat"), `${String(process.pid)} ${new Date().toISOString()}`); });
};
