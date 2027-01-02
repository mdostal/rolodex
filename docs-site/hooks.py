"""mkdocs hooks: mount files that live outside docs/ into the site.

The site is built from docs/, but several of the pages worth publishing live
elsewhere in the repo: the root README/CHANGELOG/CONTRIBUTING/SECURITY, and
the planning artifacts Hive writes under .pHive/ (design briefs and their
wireframes, the brand guide, each epic's design discussion). Copying them
into docs/ would mean two drifting copies, so this hook mounts them as
virtual files at build time instead. Nothing generated is committed.

It also rewrites relative links so that a page can keep linking the way it
does on GitHub: a link to another published file points at its page in the
site, and a link to anything else in the repo (source files, LICENSE, ...)
points at that file on GitHub.
"""

from __future__ import annotations

import os
import posixpath
import re
from pathlib import Path

from mkdocs.structure.files import File, InclusionLevel

REPO_ROOT = Path(__file__).resolve().parent.parent
GITHUB_BLOB = "https://github.com/mdostal/rolodex/blob/main/"
GITHUB_TREE = "https://github.com/mdostal/rolodex/tree/main/"

# Root files published as pages: repo path -> site path.
ROOT_PAGES = {
    "README.md": "start.md",
    "CHANGELOG.md": "project/changelog.md",
    "CONTRIBUTING.md": "project/contributing.md",
    "SECURITY.md": "project/security.md",
}

# Brand artifacts published as-is (standalone HTML pages with their own CSS).
BRAND_DIR = ".pHive/brand"

# Only the design discussion per epic is published: it carries the "why".
# Grill records, research briefs and story YAML are the per-epic churn the
# Process section deliberately leaves out; they stay readable on GitHub.
EPIC_DOC = "docs/design-discussion.md"

# Built per run: repo path -> site path for every mounted or docs/ file.
_site_path_for: dict[str, str] = {}
# Site path of each mounted page -> repo path of its source.
_source_for: dict[str, str] = {}
# Generated page content, keyed by site path.
_generated: dict[str, str] = {}
# Generated index pages, whose links are already site-relative.
_indexes = {"process/design/index.md", "process/decisions/index.md"}


def _title_from(markdown: str, fallback: str) -> str:
    match = re.search(r"^#\s+(.+)$", markdown, re.MULTILINE)
    return match.group(1).strip() if match else fallback


ACRONYMS = {"mcp": "MCP", "oauth": "OAuth", "ui": "UI"}


def _humanize(slug: str) -> str:
    words = slug.replace("-", " ").split()
    words = [ACRONYMS.get(w.lower(), w) for w in words]
    return " ".join([words[0][:1].upper() + words[0][1:], *words[1:]]) if words else slug


def _design_topics() -> list[Path]:
    return sorted(p.parent for p in (REPO_ROOT / ".pHive/design").glob("*/brief.md"))


def _epics() -> list[Path]:
    return sorted(p.parent.parent for p in (REPO_ROOT / ".pHive/epics").glob(f"*/{EPIC_DOC}"))


def _design_page(topic: Path) -> str:
    """The brief, followed by its wireframe and renditions."""
    rel = topic.relative_to(REPO_ROOT).as_posix()
    body = (topic / "brief.md").read_text(encoding="utf-8")
    sections: list[str] = []

    for html in sorted(topic.glob("*.html")):
        # Markdown links are written relative to the brief and rewritten like
        # any other link. The iframe is raw HTML, so its src is relative to
        # the rendered page's URL (process/design/<topic>/), where the
        # sidecar is mounted.
        sections.append(
            f"[Open the {html.stem} full screen]({html.name})\n\n"
            f'<iframe class="rolodex-sidecar" src="{html.name}" '
            f'title="{html.stem}" loading="lazy"></iframe>'
        )
    for txt in sorted(topic.glob("*.txt")):
        label = "Selected direction" if txt.stem == "selected" else "Wireframe"
        text = txt.read_text(encoding="utf-8").rstrip()
        sections.append(f"### {label}\n\n```text\n{text}\n```")
    renditions = topic / "renditions"
    if renditions.is_dir():
        images = sorted(renditions.glob("*.png"))
        # Selected master first, then the contact sheet; the rest stay on GitHub.
        picks = [p for p in images if p.stem.startswith("selected")]
        picks += [p for p in images if p.stem == "contact-sheet"]
        for image in picks:
            sections.append(f"![{image.stem}](renditions/{image.name})")
        if len(images) > len(picks):
            sections.append(f"All renditions: [{rel}/renditions]({GITHUB_TREE}{rel}/renditions)")

    if sections:
        body = body.rstrip() + "\n\n## Wireframes and renditions\n\n" + "\n\n".join(sections) + "\n"
    return body + f"\n\n---\n\nSource: [`{rel}`]({GITHUB_TREE}{rel})\n"


def _index_page(title: str, intro: str, entries: list[tuple[str, str]]) -> str:
    lines = [f"# {title}", "", intro, ""]
    lines += [f"- [{name}]({link})" for name, link in entries]
    return "\n".join(lines) + "\n"


def on_config(config):
    """Append the Process / Design section to the nav from what is in .pHive."""
    _site_path_for.clear()
    _source_for.clear()
    _generated.clear()

    design_nav = [{"Overview": "process/design/index.md"}]
    design_entries = []
    for topic in _design_topics():
        site = f"process/design/{topic.name}.md"
        brief = (topic / "brief.md").read_text(encoding="utf-8")
        title = _title_from(brief, _humanize(topic.name))
        title = re.sub(r"^(rolodex\s*[—-]\s*|Design Brief:\s*)", "", title, flags=re.IGNORECASE)
        title = re.sub(r":?\s*Wireframe Design Brief$", "", title).strip() or _humanize(topic.name)
        _generated[site] = _design_page(topic)
        _source_for[site] = (topic / "brief.md").relative_to(REPO_ROOT).as_posix()
        design_nav.append({title: site})
        design_entries.append((title, f"{topic.name}.md"))
    _generated["process/design/index.md"] = _index_page(
        "Design briefs",
        "Every screen and component started as a brief and a wireframe before it was built. "
        "These are the briefs as written, with the wireframe or renditions that were picked.",
        design_entries,
    )

    decisions_nav = [{"Overview": "process/decisions/index.md"}]
    decision_entries = []
    for epic in _epics():
        site = f"process/decisions/{epic.name}.md"
        source = epic / EPIC_DOC
        text = source.read_text(encoding="utf-8")
        title = _title_from(text, _humanize(epic.name))
        title = re.sub(r"^Design Discussion:\s*", "", title, flags=re.IGNORECASE)
        if title.startswith(epic.name):
            title = _humanize(epic.name) + title[len(epic.name):]
        rel = source.relative_to(REPO_ROOT).as_posix()
        _generated[site] = text.rstrip() + f"\n\n---\n\nSource: [`{rel}`]({GITHUB_BLOB}{rel}) · " \
            f"full epic record: [`.pHive/epics/{epic.name}`]({GITHUB_TREE}.pHive/epics/{epic.name})\n"
        _source_for[site] = rel
        decisions_nav.append({title: site})
        decision_entries.append((title, f"{epic.name}.md"))
    _generated["process/decisions/index.md"] = _index_page(
        "Design decisions",
        "Each epic opened with a design discussion: what was found in the code, the options, "
        "and the call that was made. One page per epic, in the words written at the time.",
        decision_entries,
    )

    config["nav"].append({
        "Process / Design": [
            {"The story": "process/index.md"},
            {"Brand": "process/brand.md"},
            {"Design briefs": design_nav},
            {"Design decisions": decisions_nav},
        ]
    })
    return config


def _add(files, config, site_path: str, *, content: str | None = None, source: Path | None = None):
    if content is not None:
        file = File.generated(config, site_path, content=content, inclusion=InclusionLevel.INCLUDED)
    else:
        file = File.generated(config, site_path, abs_src_path=str(source), inclusion=InclusionLevel.INCLUDED)
    files.append(file)


def on_files(files, config):
    for repo_path, site_path in ROOT_PAGES.items():
        _add(files, config, site_path, source=REPO_ROOT / repo_path)
        _source_for[site_path] = repo_path

    for site_path, content in _generated.items():
        _add(files, config, site_path, content=content)

    # Static sidecars next to their design pages.
    for topic in _design_topics():
        renditions = [p for p in (topic / "renditions").glob("*.png")
                      if p.stem.startswith("selected") or p.stem == "contact-sheet"]
        for path in [*topic.glob("*.html"), *renditions]:
            rel = path.relative_to(topic).as_posix()
            site = f"process/design/{topic.name}/{rel}"
            _add(files, config, site, source=path)
            _source_for[site] = path.relative_to(REPO_ROOT).as_posix()

    # The brand guide and its linked pages, served as standalone HTML.
    brand = REPO_ROOT / BRAND_DIR
    for path in sorted(brand.rglob("*")):
        if path.is_file() and path.suffix in {".html", ".png", ".svg", ".md"}:
            rel = path.relative_to(brand).as_posix()
            site = f"process/brand/{rel}"
            if path.suffix == ".md":
                # Served raw (e.g. the logo prompts linked from the contact sheet).
                site = site[:-3] + ".txt"
            _add(files, config, site, source=path)
            _source_for[site] = path.relative_to(REPO_ROOT).as_posix()

    for file in files:
        if file.src_uri in _source_for:
            _site_path_for[_source_for[file.src_uri]] = file.src_uri
        else:
            # docs/ files, and generated pages that stand in for a docs/ path.
            _site_path_for[f"docs/{file.src_uri}"] = file.src_uri
    return files


LINK = re.compile(r"(\]\()([^)\s]+)((?:\s+\"[^\"]*\")?\))")


def _rewrite(target: str, page_src: str, source_repo_path: str) -> str:
    if re.match(r"^[a-z][a-z0-9+.-]*:|^#|^/", target, re.IGNORECASE):
        return target
    path, _, fragment = target.partition("#")
    if not path:
        return target
    repo_path = posixpath.normpath(posixpath.join(posixpath.dirname(source_repo_path), path))
    if repo_path.startswith(".."):
        return target
    site = _site_path_for.get(repo_path)
    if site is not None:
        new = posixpath.relpath(site, posixpath.dirname(page_src) or ".")
    else:
        base = GITHUB_TREE if (REPO_ROOT / repo_path).is_dir() else GITHUB_BLOB
        new = base + repo_path
    return new + (f"#{fragment}" if fragment else "")


def on_page_markdown(markdown, page, config, files):
    src = page.file.src_uri
    source_repo_path = _source_for.get(src, f"docs/{src}")
    if src in _indexes:
        return markdown
    return LINK.sub(lambda m: m.group(1) + _rewrite(m.group(2), src, source_repo_path) + m.group(3), markdown)


HTML_REF = re.compile(r'((?:src|href)=")([^"#][^"]*)(")')


def on_post_build(config):
    """Point brand HTML at repo assets it references from outside .pHive/brand."""
    site_dir = Path(config["site_dir"])
    brand_out = site_dir / "process/brand"
    for html in brand_out.rglob("*.html"):
        text = html.read_text(encoding="utf-8")

        def fix(match):
            target = match.group(2)
            if re.match(r"^[a-z][a-z0-9+.-]*:|^/", target, re.IGNORECASE):
                return match.group(0)
            if target.endswith(".md"):
                return match.group(1) + target[:-3] + ".txt" + match.group(3)
            rel_dir = html.parent.relative_to(brand_out).as_posix()
            repo_path = posixpath.normpath(posixpath.join(BRAND_DIR, rel_dir, target))
            if repo_path.startswith(BRAND_DIR + "/"):
                return match.group(0)
            # Outside the brand dir: the site already ships docs/ files at
            # their own path and the app icons under assets/, otherwise fall
            # back to the file on GitHub.
            shipped = site_dir / repo_path.removeprefix("docs/")
            if not shipped.is_file():
                shipped = site_dir / "assets" / posixpath.basename(repo_path)
            if shipped.is_file():
                new = Path(os.path.relpath(shipped, html.parent)).as_posix()
            else:
                new = GITHUB_BLOB + repo_path + "?raw=true"
            return match.group(1) + new + match.group(3)

        html.write_text(HTML_REF.sub(fix, text), encoding="utf-8")
