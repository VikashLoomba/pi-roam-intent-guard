import { AssistantEntry, ToolResultEntry } from "@earendil-works/pi-roam/v1";
import { inputAuthor, saidParts } from "@earendil-works/pi-roam/v1/harness";
import { contentText, type EntryRecord, type ToolCall } from "@earendil-works/pi-roam/v1/worker";

function callFields({ id, name, arguments: args }: ToolCall) {
	return { id, name, arguments: args };
}

/** Project the same committed entry that Roam's transcript renders. Only normalized
 * roles and content blocks are used. No provider payloads, signatures or tool details. */
export function publicSummary(entry: EntryRecord, callId?: string) {
	const message = entry.model?.[0];
	if (message?.role === "user") {
		// A user role alone does not identify a sender: handoffs and compactions also use it.
		const author = inputAuthor(entry);
		if (!author) return undefined;
		const source = author.kind === "conversation" && author.main ? "delegation" : author.kind;
		const said = typeof message.content === "string" ? message.content : saidParts(message.content, entry);
		return { role: message.role, source, text: contentText(said, "\n\n") } as const;
	}
	if (message?.role === "toolResult" && ToolResultEntry.is(entry)) {
		return {
			role: message.role,
			id: message.toolCallId,
			tool: message.toolName,
			status: message.isError ? "error" : "ok",
			// Don't read images or structured details. Project visible text only
			// after the caller has matched an eligible earlier tool call.
			text: () => {
				const blocks = message.content.filter((item) => item.type === "text");
				if (blocks.reduce((n, block) => n + block.text.length + 2, 0) > 100_000) return "";
				return contentText(blocks, "\n\n");
			},
		} as const;
	}
	if (message?.role !== "assistant" || !AssistantEntry.is(entry)) return undefined;

	// Text, transcript-visible thinking and earlier calls all stop at the same boundary.
	const { content } = message;
	const at = callId === undefined ? -1 : content.findIndex((p) => p.type === "toolCall" && p.id === callId);
	const before = at < 0 ? content : content.slice(0, at);
	const target = content[at];
	const thinking =
		at < 0
			? undefined
			: before
					.flatMap((p) => (p.type === "thinking" && !p.redacted && p.thinking.trim() ? [p.thinking] : []))
					.join("\n\n");
	return {
		role: message.role,
		text: contentText(before, "\n\n"),
		thinking,
		target: target?.type === "toolCall" ? callFields(target) : undefined,
		calls: before.filter((p) => p.type === "toolCall").map(callFields),
	} as const;
}
