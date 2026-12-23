## Summary
Briefly describe what this PR changes and why.

## Verification
- [ ] `npm test` passes
- [ ] `cargo test --locked --manifest-path native/vigil-win-watcher/Cargo.toml` passes (if Rust watcher changed)
- [ ] `npm run check:hygiene` passes
- [ ] `npm run build` succeeds

## Small Review Checklist
- [ ] **Fail-Closed & boundaries**: No silent fallback on invalid keys/signatures/vaults, no elevated execution of user-writable paths, outbound `fetch` uses `redirect: 'error'` or hop allowlist
- [ ] **Lifecycle & limits**: Async callbacks re-check active state after `await`; queues/threads/retries are bounded; timers, listeners, and global DOM styles are cleaned up
- [ ] **Cross-layer alignment**: Policy changes checked across `server/policy.js`, `electron/browserBridge.ts`, and `extension/policy.js`; versions/docs/scripts stay aligned
- [ ] **Assistant interactions**: If assistant APIs or interactions changed, reviewed every affected surface in `AGENTS.md` (HTTP/MCP/stdio/desktop/prompts/docs/exploration/PRIVACY/tests) and described verification scope
- [ ] **Negative test**: Added or updated at least one failure/boundary/recovery test when behavior or security rules changed

## Notes
Any breaking changes, migration notes, or screenshots.
