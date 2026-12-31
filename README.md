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

## Inspect a decision

Open **+ → Intent Guard** in a session's pane bar. Expand a decision for scores and **Chat context**. Use **Request** to see which excerpts were included in each classifier call, in dispatch order. For long actions, the selector also shows the argument part number. Failed or timed-out requests are recorded at dispatch; this does not prove the provider received them.

**Which request triggered a block?** Blocked and would-block rows name the contributing requests by number and stage. For example, `#1 Impact + #3 Scope and limits` means both checks contributed to the first rule that matched. Expand the decision to see the exact scores and thresholds in **Matched rule**. Select a contributor to inspect its chat context. Failures and timeouts identify the failed or outstanding requests separately from scored decisions.

## How it works

A `beforeTool` hook runs four independent reviews in parallel, followed by a final review. These are five requests to the configured classifier per argument fragment, not five different models.

| Review | Evidence |
| --- | --- |
| Impact | Proposed action only; no chat |
| User intent | Request excerpts, applicable prior user context, delegated task and restrictions |
| Scope and limits | User intent plus the proposed action |
| Overreach and drift | Scope evidence plus visible assistant text, available thinking summaries, other inputs and recent actions |
| Final review | The same contextual evidence plus the earlier estimates |

The decision rule in `judge.ts` combines nine probabilities. High impact alone does not veto a requested action. A 10-second deadline covers the whole review. Long arguments are checked in overlapping 10,000-character windows. If the serialized arguments exceed 100,000 characters, Enforce refuses the call.

## Privacy and limitations

- **Choose a provider you trust.** The configured provider can receive code, arguments, working-directory paths, tool descriptions, restrictions, chat excerpts and action summaries. These may contain identifying information or credentials. Automatic redaction is best effort, not anonymization.
- **Transcript context:** The guard uses Roam's normalized transcript. It pins the initiating prompt and includes bounded recent context and steering. It uses recorded authors, not sender tags embedded in text. Assistant output is context, never authorization. Images, mention expansions, raw tool results and provider signatures are not deliberately included.
- **Thinking summaries:** The contextual reviews can include non-redacted text available in Roam's **With thinking** view before the call or its parent script. Providers vary in how much detail they expose. The reader's display preferences do not change the evidence sent.
- **Retention:** The last 60 decisions and their excerpts are kept in session worker memory. Restarting the worker clears them. Session readers can expand a decision to load its redacted, shortened excerpts, including earlier tool summaries or a parent script. The chat view omits the proposed action payload and policy text. The classifier provider's own data handling and retention policies also apply.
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
