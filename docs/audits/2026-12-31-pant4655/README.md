> Superseded by the completed three-pass audit in `docs/ariadne/2026-12-31/README.md`. The blockers below describe the earlier baseline only.

# PANT-4655: partial baseline, not three-pass sign-off

Captured 2026-12-31 UTC. Live public page at https://mdostal.github.io/rolodex/. Deployment SHA is unknown; these observations do not certify the checkout.

The application was not captured in this baseline. App flows remain outstanding.

## Provenance and scope

- Repository checkout: `bdaa65a6ce5cb232a0a9b9608b66db6553f6c8eb`.
- Ariadne: `mdostal/ariadne@a30376e4ac3fa78e94c61b0dfa8d765ca62f9664` (dev; 0.3.1).
- Required skill sources read: `firefly-events/plugin-hive@8be90f57179899a16e797a76ce792e1b9f7f7920`.
- Desktop 1440×900; mobile 390×844; signed out, GET/HEAD/OPTIONS-only crawler protections.
- Bounded baseline: at most four states per viewport, depth one, six actions per state, 90 seconds. Budget exhaustion is partial exploration, not completion.
- `crawl`, then `contrast` in light/dark, then `measure`. These are stages of one baseline, **not three iterative review/fix passes**.
- JSON and screenshots are original Ariadne outputs. Runtime prefixes in logs are replaced with `<workdir>`; config `outDir` is relative for reuse. SQLite databases and resumable checkpoints are omitted. `manifest.json` hashes retained artifacts.

## Measured coverage

Failures and needs-review counts below sum state/theme observations; they are not counts of unique UI defects. No automatic failure does not mean a clean accessibility or visual verdict.

| Surface / viewport | Crawled states | Contrast states light / dark | Automatic contrast failures | Contrast nodes needing review | States with horizontal overflow |
|---|---:|---:|---:|---:|---:|
| Page / desktop | 1 | 1 / 1 | 0 | 4 | 0 |
| Page / mobile | 1 | 1 / 1 | 0 | 6 | 0 |

See each `contrast.json` for skipped states and each `crawl.log` for capped actions and missing captures. Theme emulation is configured, but visual verification of every themed state remains outstanding. Motion was **not measured**. No product fixes were made on the basis of this limited baseline.

## Required skill preflight

- **brand-system**: existing `.pHive/brand/brand-system.yaml` and HTML guide found; no identity regenerated.
- **logo-exploration**: existing identity retained; no new logo proposed or selected by this agent. A future replacement requires the owner's contact-sheet selection.
- **design-system**: existing `.pHive/brand/tokens.json` found; token-to-implementation fidelity not certified by file presence.
- **design**: existing implementation inspected as audit input; no new screen brief or rendition approval claimed.
- **visual-qa**: Design manifest exists, but most entries have no PNG exports; formal fidelity comparison remains outstanding. The [skill](https://github.com/firefly-events/plugin-hive/blob/8be90f57179899a16e797a76ce792e1b9f7f7920/skills/visual-qa/SKILL.md) says “No design briefs found. Run `/hive:ui-design` on a story first”.
- **polish-audit**: `.pHive/audits/ui-audit/latest.yaml` absent. The [skill](https://github.com/firefly-events/plugin-hive/blob/8be90f57179899a16e797a76ce792e1b9f7f7920/skills/polish-audit/SKILL.md) requires an implementation audit first. No successful skill report or latest pointer was fabricated.

## Blockers and remaining acceptance work

1. Ariadne dev has `src/motion/contract.ts` and `catalogue.ts`, but no motion runner/CLI dispatch. `node bin/ariadne.js motion --help` prints general usage. Obtain the supported motion-capable Ariadne revision before claiming motion evidence.
2. Consus cannot be checked out with the workspace CLI: `checkout failed: repo is not configured for this workspace`. Configure its repository before completing the five-product issue.
3. Establish missing design/audit prerequisites, capture the remaining application flows on the permitted host, and perform three actual review → fix → recapture cycles across app/page, light/dark, and motion. Inspect all unresolved contrast nodes and any missed captures.
4. Ariadne's stock `scripts/env.sh` fails on this macOS host at `chmod 700 --`. The baseline used explicit task-local TMPDIR, ARIADNE_HOME, PLAYWRIGHT_BROWSERS_PATH, XDG_CACHE_HOME and ARIADNE_HOST_ROOT instead; no system HOME or shared service was changed. No heavy builds or full suites were run on hive.

This evidence preserves useful baseline work while PANT-4655 remains incomplete. Do not interpret this document or merge as the requested final sign-off.
