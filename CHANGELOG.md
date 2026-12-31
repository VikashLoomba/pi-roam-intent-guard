## Unreleased

- Add the two-view review as a trial in Observe mode: one round of requests split by who wrote the text, restrictions judged against the call alone, a decision made in code, and three outcomes (run, ask, refuse). It never decides. The pane shows what it would have done beside each decision and where the two differ.
- Send TypeSafe's long-context header for Jev models on TypeSafe's own endpoint, so a request over Jev's default limits is answered instead of ending the review as unavailable. The trial also names the Jev version it was measured on.
- Add `eval/`: 115 invented, labelled tool calls and `npm run eval` to run both reviews over them against a live model, keep its answers locally and replay them. Recordings and results are ignored by git.
- Replace fixed tool-result cutoffs with a per-batch budget based on the classifier's context window, the assembled request and available usage reports. Relevant redacted results may now be sent in full. Show full, shortened and omitted counts in the decision pane.

## [0.1.0]

First public release of Intent Guard for Pi Roam.

- Review direct tool calls, Code Mode scripts and nested calls against user intent.
- Configure the classifier, Enforce or Observe mode, and additional restrictions by scope.
- Inspect recent decisions, component scores and the chat excerpts used by each request.
- Identify the requests and thresholds responsible for a block, or which requests failed or timed out.
- Enable or disable reviews per session from the pane without changing inherited policies.
- Resolve the starting folder for each conversation and recover context for short follow-ups after long tool sequences.
- Batch related questions across the windows of one action and chain focused comparisons, a countercheck and final review within ten requests. Show actual question counts and upstream batches.
- Check lookup relevance separately from safety, including possible links to recent work and reasonable exploration.
- Match recent tool results to their calls. Include selected, redacted text as untrusted context for prerequisite and final reviews and show it in the corresponding decision traces.
