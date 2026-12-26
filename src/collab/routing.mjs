// The caller supplies the difficulty assessment. The server enforces consistency,
// rather than estimating complexity from prompt length or charging a model to classify it.
export const routingGuide = [
  "For agent-mcp-node coding, use collab_board, collab_create, collab_update claim, then collab_route. Check for overlapping work.",
  "Use MCP directly for small, well-scoped tasks, single commands, and desktop work.",
  "Only delegate complex coding tasks (multi-module changes, difficult diagnosis, iterative build/test).",
  "Read collab_status.spec before claim. Check blockedBy and fileScope. Default auto lets the assignee choose model and effort from the catalog. Respect user pins. For execution=mcp omit prompt, model and effort even if complex.",
  "Prefer an efficient coding model and medium reasoning for well-defined complex work;",
  "prefer a stronger model and higher reasoning for uncertain architecture or debugging.",
  "Check the actual supported efforts. Never assume a model is available or silently retry a failed run.",
  "Keep all edits in the returned task directory. Do not merge, push, deploy or edit the live service."
].join(" ");

export function validateRoute({complexity, model, effort, reason}, models = []) {
  if (!reason?.trim()) throw Error("Explain your routing decision");
  if (complexity === "simple") {
    if (model || effort) throw Error("Simple tasks use direct MCP only");
    return "mcp";
  }
  if (complexity !== "complex") throw Error("Expected simple or complex");
  const selected = models.find(m => m.id === model);
  if (!selected || !selected.efforts.includes(effort)) {
    throw Error("Choose an available model and supported reasoning effort from the catalog");
  }
  return "codex";
}
