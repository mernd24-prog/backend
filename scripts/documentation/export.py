"""Create local, print-friendly review copies; no external scripts or assets."""
from pathlib import Path
import html
import json
import math
import re
import sys
from html.parser import HTMLParser
import markdown

ROOT = Path(__file__).resolve().parents[3]
DOCS = ROOT / 'docs' / 'requirements'


def diagram_svg(code, destination):
    entities = {}
    edges = []
    current = None
    for line in code.splitlines():
        found = re.match(r'\s*(\w+)\s*\{\s*$', line)
        if found:
            current = found.group(1)
            entities.setdefault(current, [])
            continue
        if current and line.strip() == '}':
            current = None
            continue
        if current:
            field = line.strip().split()
            if len(field) >= 2:
                entities[current].append((field[1], field[0], field[2] if len(field) > 2 else ''))
            continue
        found = re.match(r'\s*(\w+)\s+([|o}{.\-]+)\s+(\w+)\s*:\s*"([^"]+)"', line)
        if found:
            a, notation, b, label = found.groups()
            entities.setdefault(a, [])
            entities.setdefault(b, [])
            edges.append((a, b, notation, label))
    columns = min(3, max(len(entities), 1))
    card_w, gap, margin = 410, 100, 42
    positions = {}
    row_bottoms = {}
    y = 98
    names = list(entities)
    for start in range(0, len(names), columns):
        row = names[start:start + columns]
        heights = [70 + max(len(entities[n]), 1) * 21 for n in row]
        for index, (name, height) in enumerate(zip(row, heights)):
            positions[name] = (margin + index * (card_w + gap), y, height)
            row_bottoms[name] = y + max(heights)
        y += max(heights) + gap
    width = columns * card_w + (columns - 1) * gap + margin * 2
    height = y + 45
    title = destination.stem.replace('-', ' ').title()
    out = [f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {width} {height}" role="img" aria-label="{html.escape(title)}">', '<defs><marker id="arrow" markerWidth="10" markerHeight="10" refX="9" refY="5" orient="auto"><path d="M0,0 L10,5 L0,10" fill="none" stroke="#64748b"/></marker></defs>', f'<rect width="{width}" height="{height}" fill="#f4f7fb"/>', f'<text x="42" y="37" font-size="22" font-family="Arial" fill="#142d4e" font-weight="700">{html.escape(title)}</text>', '<text x="42" y="64" font-size="13" font-family="Arial" fill="#475569">SQL = PostgreSQL · MDB = MongoDB · key/relationship notation follows the ERD register · full embedded paths in dictionary</text>']
    for index, (a, b, notation, label) in enumerate(edges):
        x1, y1, h1 = positions[a]
        x2, y2, h2 = positions[b]
        if a == b:
            d = f'M{x1+card_w} {y1+25} C{x1+card_w+60} {y1-20} {x1+card_w+60} {y1+100} {x1+card_w} {y1+65}'
        elif y1 == y2 and abs(x1-x2) < card_w + gap + 1:
            start = x1 + card_w if x1 < x2 else x1
            end = x2 if x1 < x2 else x2 + card_w
            d = f'M{start} {y1+30} L{end} {y2+30}'
            label_x, label_y = (start+end)/2, y1+22
        elif y1 == y2:
            route_y = y1 - 20 - (index % 2) * 7
            d = f'M{x1+card_w/2} {y1} V{route_y} H{x2+card_w/2} V{y2}'
            label_x, label_y = (x1+x2+card_w)/2, route_y-4
        else:
            down = y1 < y2
            start_y = y1+h1 if down else y1
            end_y = y2 if down else y2+h2
            source_lane = row_bottoms[a]+gap/3 if down else y1-gap/3
            target_lane = y2-gap/3 if down else row_bottoms[b]+gap/3
            gutter = x1+card_w+gap/2+(index % 3)*7
            d = f'M{x1+card_w/2} {start_y} V{source_lane} H{gutter} V{target_lane} H{x2+card_w/2} V{end_y}'
            label_x = (gutter+x2+card_w/2)/2
            label_y = target_lane-4-(index % 2)*11
        if a == b:
            label_x, label_y = x1+card_w+20, y1+8
        dash = 'stroke-dasharray="6 4"' if '..' in notation else ''
        out.append(f'<path d="{d}" fill="none" stroke="#94a3b8" stroke-width="1.5" {dash} marker-end="url(#arrow)"><title>{html.escape(a + " → " + b + ": " + label + " [" + notation + "]")}</title></path>')
        out.append(f'<text x="{label_x}" y="{label_y}" text-anchor="middle" font-family="Arial" font-size="12" fill="#334155" stroke="#f4f7fb" stroke-width="4" paint-order="stroke">{html.escape(label + " [" + notation + "]")}</text>')
    for name in names:
        x, top, card_h = positions[name]
        color = '#173c66' if name.startswith('SQL_') else '#196552'
        out.extend([f'<rect x="{x}" y="{top}" width="{card_w}" height="{card_h}" rx="7" fill="white" stroke="#cbd5e1"/>', f'<path d="M{x+7} {top} H{x+card_w-7} Q{x+card_w} {top} {x+card_w} {top+7} V{top+39} H{x} V{top+7} Q{x} {top} {x+7} {top}" fill="{color}"/>', f'<text x="{x+12}" y="{top+26}" font-family="Arial" font-size="16" font-weight="700" fill="white">{html.escape(name)}</text>'])
        fields = entities[name]
        if not fields:
            out.append(f'<text x="{x+12}" y="{top+65}" font-family="Arial" font-size="13" fill="#64748b">Business relationship view — see data dictionary</text>')
        for index, (field, field_type, key) in enumerate(fields):
            yy = top + 62 + index * 21
            if index % 2 == 0:
                out.append(f'<rect x="{x+1}" y="{yy-15}" width="{card_w-2}" height="21" fill="#f1f5f9"/>')
            out.append(f'<text x="{x+12}" y="{yy}" font-family="monospace" font-size="12" fill="#172d45">{html.escape(field[:38])}</text>')
            out.append(f'<text x="{x+card_w-12}" y="{yy}" text-anchor="end" font-family="monospace" font-size="10" fill="#64748b">{html.escape((field_type[:16] + (" " + key if key else "")))}</text>')
    if edges:
        legend_y = height - 22
        out.append(f'<text x="42" y="{legend_y}" font-family="Arial" font-size="12" fill="#475569">Arrow labels and cardinalities: inspect the editable Mermaid source or relationship register; SVG line hover shows the source relationship.</text>')
    out.append('</svg>')
    destination.write_text('\n'.join(out))


CSS = '''
:root{--ink:#203348;--blue:#173c66;--rule:#d5dee8}*{box-sizing:border-box}body{margin:0;color:var(--ink);background:#edf1f6;font:15px/1.65 Arial,Helvetica,sans-serif}.toolbar{background:#173c66;color:white;padding:15px 5%;display:flex;gap:24px;position:sticky;top:0;z-index:2}.toolbar a{color:white;text-decoration:none}.sheet{max-width:1200px;margin:30px auto;background:white;padding:54px 64px;box-shadow:0 4px 20px #173c6610}h1{font-size:34px;margin:0;color:var(--blue);letter-spacing:-.5px}h2{font-size:23px;color:var(--blue);padding-top:30px;border-top:2px solid var(--rule);margin-top:35px}h3{font-size:18px;color:var(--blue);padding-top:15px}h4{font-size:16px}p{margin:14px 0}a{color:#165a91}table{border-collapse:collapse;width:100%;margin:20px 0;font-size:12px;table-layout:auto}th{background:#e8eef5;color:#173c66;text-align:left}th,td{border:1px solid var(--rule);padding:9px 11px;vertical-align:top;overflow-wrap:anywhere}tr:nth-child(even) td{background:#fafbfd}.requirements td:first-child,.requirements th:first-child{white-space:nowrap;min-width:95px;width:95px}code{font-size:.88em;overflow-wrap:anywhere}pre{overflow:auto;background:#f3f6f9;padding:18px;border:1px solid var(--rule);font-size:12px;white-space:pre-wrap}figure{margin:24px 0;break-inside:avoid}figure img{width:100%;height:auto;border:1px solid var(--rule)}figcaption{font-size:12px;color:#64748b;margin:8px 0}.edition{font-size:11px;text-transform:uppercase;letter-spacing:1.5px;color:#64748b;margin-bottom:24px}.footer{margin-top:45px;border-top:1px solid var(--rule);padding-top:15px;font-size:11px;color:#64748b}li{margin-bottom:6px}@media(max-width:800px){.sheet{padding:28px 20px;margin:0}table{font-size:11px}th,td{padding:6px}.toolbar{position:static;font-size:13px}}@media print{@page{size:A4;margin:16mm 12mm}body{background:white;font-size:9.5pt;line-height:1.4}.toolbar{display:none}.sheet{margin:0;padding:0;max-width:none;box-shadow:none}h1{font-size:26pt}h2{font-size:16pt;break-after:avoid}h3{font-size:12pt;break-after:avoid}table{font-size:8pt}th,td{padding:5px 6px}thead{display:table-header-group}tr{break-inside:avoid}a{color:inherit;text-decoration:none}figure img{max-height:220mm;object-fit:contain}pre{font-size:8pt}p{orphans:3;widows:3}}
'''


def export_all():
    for source in (DOCS / 'diagrams').glob('*.mmd'):
        diagram_svg(source.read_text(), source.with_suffix('.svg'))
    for source in DOCS.rglob('*.md'):
        value = source.read_text()
        count = 0
        def render_diagram(match):
            nonlocal count
            count += 1
            asset = source.parent / f'{source.stem}-diagram-{count:02}.svg'
            diagram_svg(match.group(1), asset)
            return f'\n<figure><a href="{asset.name}"><img src="{asset.name}" alt="Entity relationship diagram {count}"></a><figcaption>Figure {count}. Open the diagram for full-size viewing. Exact relationship types and cardinalities are retained in the Markdown/Mermaid source.</figcaption></figure>\n'
        value = re.sub(r'```mermaid\n(.*?)\n```', render_diagram, value, flags=re.S)
        body = markdown.markdown(value, extensions=['tables', 'fenced_code', 'toc', 'sane_lists'])
        body = body.replace('<table>\n<thead>\n<tr>\n<th>ID</th>', '<table class="requirements">\n<thead>\n<tr>\n<th>ID</th>')
        def convert_link(match):
            target = match.group(1)
            file, sep, fragment = target.partition('#')
            resolved = (source.parent / file).resolve()
            if file.endswith('.md') and DOCS in resolved.parents:
                target = file[:-3] + '.html' + (sep + fragment if sep else '')
            return 'href="' + target + '"'
        body = re.sub(r'href="([^"]+)"', convert_link, body)
        main_prefix = '' if source.parent == DOCS else '../'
        title = next((line.lstrip('# ').strip() for line in source.read_text().splitlines() if line.startswith('# ')), source.stem)
        if source.stem in ('FRD', 'ERD'):
            title = 'Sam Global Marketplace — ' + ('Functional Requirements Document' if source.stem == 'FRD' else 'Entity Relationship Document')
        print_style = '@page{@bottom-right{content:counter(page);font:8pt Arial;color:#64748b}@bottom-left{content:"Sam Global Marketplace · Rev 1.0";font:8pt Arial;color:#64748b}}'
        output = f'''<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>{html.escape(title)}</title><style>{CSS}{print_style}</style></head><body><nav class="toolbar"><a href="{main_prefix}README.html">Review pack</a><a href="{main_prefix}FRD.html">FRD</a><a href="{main_prefix}ERD.html">ERD</a><a href="{main_prefix}COVERAGE.html">Coverage</a></nav><main class="sheet"><div class="edition">Sam Global Marketplace · Revision 1.0 · 16 December 2026</div>{body}<div class="footer">Technical review draft · Source baseline: 16 December 2026 · Approval and runtime acceptance recorded separately.</div></main></body></html>'''
        source.with_suffix('.html').write_text(output)
    print('Created print-friendly HTML and local SVG diagrams; no CDN or external asset dependency.')


class LinkParser(HTMLParser):
    def __init__(self):
        super().__init__()
        self.ids = set()
        self.links = []
    def handle_starttag(self, tag, attrs):
        values = dict(attrs)
        if values.get('id'):
            self.ids.add(values['id'])
        if values.get('href'):
            self.links.append(values['href'])
        if tag == 'img' and values.get('src'):
            self.links.append(values['src'])


def check_exports():
    parsed = {}
    for source in DOCS.rglob('*.html'):
        parser = LinkParser()
        parser.feed(source.read_text())
        parsed[source.resolve()] = parser
    count = 0
    for source, parser in parsed.items():
        for target in parser.links:
            if re.match(r'^(https?:|mailto:|data:)', target):
                continue
            file, sep, fragment = target.partition('#')
            destination = (source.parent / file).resolve() if file else source
            assert destination.exists(), f'Broken HTML link: {source.name}: {target}'
            if fragment and destination in parsed:
                assert fragment in parsed[destination].ids, f'Missing anchor: {source.name}: {target}'
            count += 1
    print(f'HTML export checks passed: {len(parsed)} documents; {count} local links/assets.')


if __name__ == '__main__':
    if '--check' not in sys.argv:
        export_all()
    check_exports()
