## Summary
Briefly describe what this PR changes and why.

## Verification
- [ ] `npm test` passes
- [ ] `cargo test --locked --manifest-path native/vigil-win-watcher/Cargo.toml` passes (if Rust watcher changed)
- [ ] `npm run check:hygiene` passes
- [ ] `npm run build` succeeds
- [ ] `git diff --check` is clean
- [ ] UI changes: stated whether actual rendering was checked (screenshot/preview/smoke) or explicitly marked unverified

## Review Checklist
Project rules live in `AGENTS.md` (single source of truth); confirm against the categories there instead of copying them here:
- [ ] Security & reliability invariants in `AGENTS.md` (fail-closed, permissions, outbound requests, bounded resources, cross-layer policy parity)
- [ ] Assistant API & interaction surfaces in `AGENTS.md` reviewed when enums, fields, receipts, permissions, prompts, or docs changed; prompt/contract tests updated
- [ ] Negative/boundary test added or updated when behavior or security rules changed
- [ ] User-visible copy and feature guide/exploration entries checked for duplicates or stale promises

## Notes
Link the review evidence and relevant checks for this commit. For UI changes, include the UI/UX review and screenshots required by AGENTS.md.

Any breaking changes, migration notes, or unverified items (real desktop, external services, etc.).
