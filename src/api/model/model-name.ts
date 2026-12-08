const COMMAND_WORDS: readonly string[] = ["list", "help"];

export function modelNameProblem(model: string): string | null {
  if (model.length === 0) return "it is empty";
  if (model.startsWith("-")) return "it is an option, not a model id";
  if (/\s/.test(model)) return "a model id has no spaces";
  if (COMMAND_WORDS.includes(model)) return "it is a command word, not a model id";
  return null;
}

export const offersModel = (ids: string[], model: string): boolean => ids.some(id => id === model || id.replace(/-\d{8}$/, "") === model);
