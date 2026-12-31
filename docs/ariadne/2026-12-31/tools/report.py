import pathlib,json,collections,subprocess,shutil
root=pathlib.Path(__file__).resolve().parent.parent
repos=['consus','auriga','rolodex','gigradar','oss-audit']
changes={
'consus':'Added the onboarding main landmark, reduced mobile welcome spacing, enlarged onboarding controls and text, and increased landing-page brand/link/tab hit areas without changing marks.',
'auriga':'Enlarged dashboard navigation, theme and documentation hit areas; raised small labels to 12px; enlarged landing-page controls and links.',
'rolodex':'Enlarged contact-name and mobile navigation targets; allowed complete landing-page preview descriptions to wrap; enlarged footer and prose links.',
'gigradar':'Enlarged mobile command-strip and settings controls; prioritized the daily-send count on mobile; enlarged landing-page controls/links and small labels.',
'oss-audit':'Review found no actionable visual defect in the sampled landing-page states; retained the existing implementation.'}
for repo in repos:
 d=root/repo/'docs/ariadne/2026-12-31';d.mkdir(parents=True,exist_ok=True)
 rows=[]; details=[]
 for n in [1,2,3]:
  for surf in (['page'] if repo=='oss-audit' else ['app','page']):
   for p in sorted((d/f'pass-{n}'/surf/'runs').glob('*/findings.json')):
    data=json.loads(p.read_text());counts=collections.Counter(f['severity'] for f in data['findings']);rows.append(f"| {n} | {surf} | {data['member']['width']} | {counts['major']} | {counts['minor']} | {counts['info']} |")
    if n==3:
     for f in data['findings']:details.append(f"- {surf}/{data['member']['width']}: **{f['check']}** — {f['evidence']}")
 text=f'''# PANT-4655 — {repo}: three saved review passes

{changes[repo]}

## Scope and method

Three sequential passes: baseline review, fixes and second capture, residual fixes and final recapture. Each covers the local {'landing page only (CLI product)' if repo=='oss-audit' else 'app and landing page'} at **390×844 and 1280×900**, light and dark. Screenshots, browser observations, Ariadne crawl graphs, contrast results, digests and check findings are saved per pass. The dated folder uses UTC (December 30 local time).

This is a bounded representative-state audit, following heimdall PR #196, not exhaustive application traversal: Ariadne `maxStates=1`, `maxDepth=0` per surface/viewport. Consus uses empty onboarding; Auriga an empty board; Rolodex two synthetic contacts; GigRadar an isolated fresh Today dashboard. No live accounts or integrations were used. Oss-audit has no app UI. Supplementary interaction probes cover project-name entry without submission, Activity, a synthetic contact, assistants dock, landing demo tabs/theme toggles, as applicable.

**Motion probes are supplementary browser evidence, never an Ariadne score.** `browser-probes.json` records initial and hover/focus animations; `interactions/*/results.json` records an action then animation samples at successive 0/80/350ms waits, in normal and reduced motion at both widths/themes. An empty sample means no animation observed at those instants, not proof every possible animation is absent. The Next.js development indicator is hidden only in supplementary GigRadar captures from pass 2 onward.

Ariadne revision: `a30376e4ac3fa78e94c61b0dfa8d765ca62f9664`. Motion method adapted from heimdall PR #196 at `4be3e146a24358bce7e8590654b5c78fee298e6d`. No logo assets, geometry or colors changed.

## Automated findings by pass

Raw Ariadne counts; retained review flags are not silently dismissed or relabeled as passes.

| Pass | Surface | Width | Major | Minor | Info |
|---|---|---|---|---|---|
'''+ '\n'.join(rows)+'''

## Final adjudication and limits

Animated odometer reels in Auriga/GigRadar landing pages deliberately clip adjacent hidden digits; the visible number is readable and the reel is aria-hidden with a separate accessible value. Their `clipped-text` findings are retained as reviewed false positives, not removed from source evidence. `contrast-review` means axe could not resolve text over gradients/overlapping content; visual review checks legibility but is not a numeric contrast certification. Intentionally scrollable mobile navigation and tab bars are not document overflow. Ariadne retains `dead-end/coverage` undecided because the bounded crawl does not explore the navigation graph.

Final raw findings:

'''+ ('\n'.join(details) or '- None in the completed final findings files.')+'''

## Validation

The saved browser matrix checks HTTP status, document overflow and page errors in both motion modes. See `validation.json` for exact totals and any exceptions. Scoped checks: Consus AddProjectForm (17 tests), GigRadar nav-header (3 tests), Auriga App.jsx oxlint, plus whitespace checks across all five changes. Full suites and production builds are deferred to the dragon review gate per hive runtime instructions.

## Reproduction

`tools/` contains the exact adapted runners, target matrix and isolated fixture servers. Arrange the five repositories and Ariadne as sibling checkouts in a workspace, copy `tools/*` into its `audit-tools/`, and copy `tools/run-ariadne.py` to the workspace root. Install repository dependencies and Ariadne Playwright Chromium. The wrapper expects browser/cache directories under `ariadne/.scratch/pant4655/`; install Chromium with that `PLAYWRIGHT_BROWSERS_PATH`. Run `python3 audit-tools/servers.py` in the foreground, then `python3 audit-tools/run-pass.py N` and `python3 run-ariadne.py node ../audit-tools/interactions.mjs`. Stop the server launcher with Ctrl-C. Never connect these fixtures to operator data. Existing saved pass directories are immutable evidence: use a new dated directory for a rerun.

## Skills and design decisions

The existing identities and token sources are retained under brand-system, logo-exploration and design-system review. No replacement logo or design direction is commissioned. Design-review implementation critique and subsequent visual checks compare actual captures with the existing product treatment. This does not claim a completed formal visual-qa wireframe-fidelity workflow: the repositories do not all provide the required brief/export manifest. The separate polish-audit report builds on the saved implementation audit and records optional future motion opportunities; it does not authorize extra animation work.

Pass 1 records the unmodified baseline. Pass 2 verifies initial target-size, type and spacing changes; its remaining specificity/inline-link findings prompted the final corrections. Pass 3 verifies the corrected source. Auriga footer grouping and GigRadar’s version-warning target received additional focused recaptures; earlier attempts remain in `review-followups`. Pass-3 landing probes load lazy images and scroll reveal triggers before capture, following review of blank below-fold frames in pass 2. Final supplementary interactions were rerun after link sizing; earlier results are also retained. GigRadar had one `Invalid or unexpected token` browser error in pass 1; raw evidence retains it, and the final recapture observed the same message in one desktop dark normal-motion case. See `development-error-recheck.json` for the separate 12-load reproduction check, which observed no errors; no cause is inferred from the message alone. Its final dev preview also displays a processes-out-of-step/version warning after commits made while the isolated server was running. The banner is retained and readable; these captures do not certify operational health.

Only review artifacts are committed; crawler SQLite/checkpoint caches are omitted. Absolute paths in raw tool output describe the capture environment and are not public artifact links. See `manifest.json` for committed evidence checksums.
'''
 (d/'README.md').write_text(text)
 tools=d/'tools';tools.mkdir(exist_ok=True)
 for name in ['run-pass.py','report.py','validate.py','gigradar-errors.mjs','probe.mjs','interactions.mjs','servers.py','targets.json','consus-fixture.ts','rolodex-fixture.ts','package.json']:
  shutil.copyfile(root/'audit-tools'/name,tools/name)
 shutil.copyfile(root/'run-ariadne.py',tools/'run-ariadne.py')
 old=root/repo/'docs/audits/2026-12-31-pant4655/README.md'
 if old.exists() and not old.read_text().startswith('> Superseded'):
  old.write_text('> Superseded by the completed three-pass audit in `docs/ariadne/2026-12-31/README.md`. The blockers below describe the earlier baseline only.\n\n'+old.read_text())
