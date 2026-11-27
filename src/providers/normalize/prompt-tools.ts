import type { ChatMessage } from "../../core/types.ts";
import type { ToolSchema } from "../types.ts";

export function buildToolPrompt(tools: ToolSchema[]): string {
  const lines = tools.map((t) => `- ${t.name}: ${t.description.split("\n")[0]?.slice(0, 240)}\n  parameters: ${JSON.stringify(t.parameters)}`);
  return [
    "You can use tools. To call a tool, reply with one or more blocks in exactly this form and nothing else after them:",
    '<tool_call>{"name": "<tool name>", "arguments": {<json arguments>}}</tool_call>',
    "Results come back in the next message inside <tool_result> tags. Call a tool only when needed; otherwise answer normally.",
    "Available tools:",
    ...lines,
  ].join("\n");
}

export function toPromptMessages(messages: ChatMessage[], tools: ToolSchema[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  let injected = false;
  for (const msg of messages) {
    if (msg.role === "system" && !injected) {
      out.push({ ...msg, content: `${msg.content}\n\n${buildToolPrompt(tools)}` });
      injected = true;
      continue;
    }
    if (msg.role === "assistant" && msg.toolCalls?.length) {
      const calls = msg.toolCalls
        .map((tc) => `<tool_call>{"name": ${JSON.stringify(tc.name)}, "arguments": ${tc.arguments || "{}"}}</tool_call>`)
        .join("\n");
      out.push({ role: "assistant", content: [msg.content, calls].filter(Boolean).join("\n") });
      continue;
    }
    if (msg.role === "tool") {
      out.push({ role: "user", content: `<tool_result name="${msg.toolName ?? "tool"}">\n${msg.content}\n</tool_result>` });
      continue;
    }
    out.push(msg);
  }
  if (!injected) out.unshift({ role: "system", content: buildToolPrompt(tools) });
  return out;
}
