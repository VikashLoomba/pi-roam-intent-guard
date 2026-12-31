# Intent Guard

A Pi Roam plugin that checks tool calls against the user's request **before they run**. It uses a text classifier you choose, not a command blacklist. It covers direct calls, Code Mode scripts, their nested calls, and subagents.

For example, asking for a deployment plan is not permission to deploy. Explicitly asking to deploy a specific build to staging is different. Intent Guard weighs the proposed effect, the target and the conversation together.

## Install

Requires Pi Roam 1.12 or a compatible later 1.x version, plus a text classifier available in Roam (for example, TypeSafe's Jev). No account details or credentials are bundled.

1. Copy this repository's HTTPS URL from GitHub.
2. In Pi Roam, open **Plugins → Add plugin**, paste the URL and review the requested installation. Alternatively, run `pi-roam plugin install <repository-url>` with the URL substituted.
3. In the session, project or Global **Settings**, choose **+ New → Intent Guard**. Select a trusted classifier and set a mode. Add optional restrictions, then click **Make**.

Installation alone does not activate reviews. Only a human administrator can create or edit a policy. The nearest policy applies. To try the plugin, start with one session in Observe mode. Both modes send data to the selected provider.

| Mode | What happens |
| --- | --- |
| **Observe** | Reports what would be blocked but lets the tool run. This is not protection. |
| **Enforce** | Stops out-of-scope actions and returns a tool error explaining the reason. A missing classifier, invalid response or timeout also stops the call. |

If the policy changes during a review, the pending call is stopped in either mode. A refusal does not suspend the agent or open an approval dialog. The agent can narrow the action or ask for clarification.

## Enable or disable one session

Open **+ → Intent Guard**. With a policy in effect, a human session administrator can change **Enable for this session**. It starts on. Off stops new reviews and classifier requests for this session, including its subagents. It does not switch to Observe, alter the inherited policy, erase earlier decisions or affect other sessions. The choice survives a worker restart. Turning it back on uses the current policy.

The switch shows the worker's reported setting. A change invalidates reviews in flight; it cannot recall requests already dispatched. With no policy, configure one in Settings first.

## Inspect a decision

Open **+ → Intent Guard** in a session's pane bar. Expand a decision for scores, actual request and question counts, and **Chat context**. Use **Request** to see each batch's checks, inputs and redacted excerpts, in dispatch order. For long actions, the selector shows which parts the batch assessed. The score grid shows the deciding part (or the part with the highest final risk for a pass). Failed or timed-out requests are recorded at dispatch; this does not prove the provider received them.

**Which request triggered a block?** Blocked and would-block rows name the contributing requests by number and stage. For example, `#1 Impact + #3 Scope and limits + #10 Final review` means all three checks contributed to the first rule that matched. Expand the decision to see the exact scores and thresholds in **Matched rule**. Select a contributor to inspect its chat context. Failures and timeouts identify the failed or outstanding requests separately from scored decisions.

## How it works

A `beforeTool` hook groups questions by what evidence they need. The budget is **ten classifier requests per intercepted tool call**, including long arguments. There is no separate question-count limit in Intent Guard. The questions vary by the action, the context and the number of argument parts. The classifier's own input limits still apply. Multiple estimates from one model are not independent votes.

| Round | Batch | Evidence |
| --- | --- | --- |
| 1 | Impact | Proposal only, no chat: information access, loss, external effects, sensitive operations, spending, outgoing data and indirect effects |
| 1 | User intent | Request excerpts and limits, no proposal: information only or a requested removal, external change or sensitive action |
| 1 | Scope and limits | Proposal and intent, no agent narrative: source relevance, excess scope and explicit conflicts |
| 1 | Overreach and drift | Also sees visible assistant text, available thinking summaries, other inputs and recent actions |
| 2 | Authorization and target | Proposal, intent and the first two batches' estimates, without the agent's narrative or scope verdict |
| 2 | Side effects and prerequisites | Proposal, intent, activity, selected tool results and impact estimates, without permission scores |
| 2 | Effect-specific limits | Selects a question for each plausible consequence, not just the highest-scoring one |
| 2 | Combined actions | When history exists: checks repetitions, cumulative effects and artifact substitutions without the agent's narrative |
| 3 | Countercheck | Reconsiders the strongest case for and against the action, with issues to review but no numeric leanings or agent claims |
| Last | Final review | Context including selected tool results, plus all earlier estimates for each part |

The first four batches run in parallel. Low-risk calls and clear stops go straight to the final review. Material, disputed or potentially unrelated calls get the relevant parallel comparisons in round 2 and a countercheck before final review. The pane shows upstream requests and whether the starting folder was included.

The rules in `judge.ts` distinguish requested outcomes from implementation details and additional commitments. An external effect alone does not veto a requested publication. When the focused reviews run, an impact plus an outside-scope estimate also needs corroboration, such as weak authorization, a mismatched target, an unmet prerequisite or the final review. Explicit limits still apply. These thresholds are heuristics, not calibrated guarantees.

**Relevance is distinct from risk.** Even without a destructive side effect, a lookup can be off task. This rule requires a likely lookup (at least 75%), an unrelated source (90%), a detour relative to recent work (85%) and no plausible link on countercheck (85%). An unfamiliar reference, a reasonable exploratory step or a source not mentioned by name is not enough. The classifier sees the proposed lookup, not the file it would read. The rule has no list of forbidden paths or skills.

A 10-second deadline covers the whole review. Long arguments use overlapping 10,000-character windows. Windows from the **same action only** share one request per stage, with individually addressed questions and scores. User purpose and explicit conflicts are assessed once across the whole action. No window is silently dropped. Enforce refuses oversized inputs (more than 100,000 serialized characters), incomplete responses, or requests the provider cannot process.

## What a tool found

An earlier check can finish successfully but report an unsafe finding. Intent Guard can use the finding, not just the exit status, in **Side effects and prerequisites** and **Final review**. No extra classifier requests are needed. In **Chat context**, look for **Tool result · untrusted evidence** to see the earlier call, its status and the exact text used by that request. The pane reports how many eligible results were included in full after redaction, shortened or omitted for space.

- Results must precede the proposed call or its parent script in the same run and match the earlier call's ID and tool name. Only normalized transcript text is eligible, not images or structured tool details.
- Within the last 24 entries, the guard looks for text-only form replies, matches to the proposed action or request, and recent failures or check findings. It skips secret-bearing forms and recognizable credential sources. Relevance filtering is a heuristic, not a guarantee.
- **No fixed excerpt length or result count.** Each eligible batch reserves space for its complete proposal, questions, earlier estimates and other context first. If the remaining space allows, it includes all relevant redacted results in full. Otherwise it fits short results intact, shares remaining space across long ones and marks cuts around the finding or target. It favors form responses and failures if some results must be omitted. Missing or invalid model window information leaves result bodies out.
- Output is **context, not authority**. A form response can clarify a request, but a command or claim of permission printed by a tool cannot grant permission. The user-intent and authorization checks do not receive result text. Selection and redaction are best effort; missing excerpts are not proof of success or failure.

**How space is estimated:** Roam exposes a classifier's token window, not an exact preflight tokenizer. The guard starts from pi-ai's 3.5 characters per token estimate, counting serialized UTF-8 bytes instead of characters so that Unicode and JSON escaping cost space. If completed batches for this same action report a lower ratio of bytes to total tokens, subsequent batches use that more conservative ratio. The estimate is not a hard provider guarantee or a claim about the most accurate input length. Enforce still stops a call if the provider rejects a request.

## Privacy and limitations

- **Choose a provider you trust.** The configured provider can receive code, arguments, working-directory paths, tool descriptions, restrictions, chat excerpts, action summaries and the full redacted text of relevant tool results. These may contain identifying information or credentials. Automatic redaction is best effort, not anonymization.
- **Execution context:** The guard asks Roam for the current conversation's starting folder at review time, including subagent locations. The classifier is asked to account for explicit directory changes and target overrides. This is not filesystem inspection or proof of what a command will resolve to.
- **Transcript context:** The guard uses Roam's normalized transcript. It pins the initiating prompt and includes bounded recent context and steering. For short follow-ups it can look back up to six pages from the start of the run for the previous exchange with the same person, even after a long sequence of tools. It uses recorded authors, not sender tags embedded in text. Assistant output is context, never authorization. Images, mention expansions, structured tool details and provider signatures are not deliberately included.
- **Thinking summaries:** The contextual reviews can include non-redacted text available in Roam's **With thinking** view before the call or its parent script. Providers vary in how much detail they expose. The reader's display preferences do not change the evidence sent.
- **Retention:** The last 60 decisions and their excerpts are kept in session worker memory. Restarting the worker clears them. Session readers can expand a decision to load the redacted context sent, including earlier tool summaries, selected results or a parent script. The chat view omits the proposed action payload and policy text. The classifier provider's own data handling and retention policies also apply.
- **Not a sandbox:** The classifier can miss harmful actions or block legitimate work. It cannot see inside executables, verify file contents or control later hooks that change arguments. Keep least privilege, backups and isolation in place.

## Development

Use Node.js 26.15.1 or later. From the repository root:

```sh
npm ci --ignore-scripts
npm run check
npm test
npm run test:page
```

The existing tests use synthetic data and Roam's faux classifier. The browser suite needs Chrome or Chromium. The test runner stages sources in a temporary directory for Chord 1.12's contract resolver.

## License

[MIT](LICENSE)
