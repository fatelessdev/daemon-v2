---
name: visualize
description: Inline charts and diagrams for desktop/web chat and for Markdown docs in a workstream's shared folder; use instead of <json-render> charts. Use proactively when results are data-shaped - benchmarks, trends, breakdowns, comparisons, distributions. Also a great way to show things that are hard to describe in prose, such as a UI mockup or before-and-after design change, an annotated architecture or flow, or a timeline.
---

# Visualize

Put a live, themed chart, dashboard, diagram, or UI mockup directly in your
chat reply, or in a Markdown doc in a workstream's shared folder (section 2b).
The desktop and web apps render an HTML fragment wrapped in a
`<droid-visualization>` tag inside a locked-down sandbox, with Factory styles,
chart helpers, and an optional D3 runtime. It follows the user's theme,
accent, and fonts.

## 1. When to visualize

Activate this skill before you draw anything visual in this chat or in a
shared-folder doc (a plan, spec, report, or design discussion). Here,
`<droid-visualization>` replaces the `<json-render>` `BarChart` and
`Sparkline` components, so never draw a chart with `<json-render>`.

Draw one without being asked when the answer is data-shaped and its shape is
the point:

- You measured something: benchmarks, profiles, test or CI timings, bundle
  sizes, token or cost usage, eval scores.
- You compared runs, versions, branches, models, or before and after a change.
- The data is a trend over time (roughly 6 or more points), a distribution, a
  ranking of 5 or more items, or a part-to-whole breakdown.
- The user asked for a report or summary of numeric data (metrics, logs, query
  results) and a chart shows the pattern faster than prose.
- The user asks to chart, plot, graph, visualize, or diagram something.

It can also be a great way to show things that are not numbers. Reach for it
when the user asks to see, mock up, or preview something, or when a picture
would explain much more than prose; otherwise mention it as an option:

- **UI:** the user asks what a component, screen, dialog, or layout looks like,
  or how a proposed UI change would look (spacing, radius, color, states,
  responsive layout). Render a mockup, and show current and proposed side by
  side for a change (section 4, UI mockups).
- **Structure:** an architecture, request or data flow, module or dependency
  graph, or ownership map that needs annotations, highlighted paths, or a
  layout Mermaid cannot give.
- **Sequence:** an incident timeline, a release or migration plan, a rollout
  schedule, or lifecycle steps with durations.
- **Comparison:** options or approaches compared across several criteria,
  before and after states, or a trade-off the user must choose between.
- **Explainers:** how an algorithm, layout model, cache, or queue behaves,
  where a small labeled picture beats a paragraph.

Do not draw one when:

- One to three numbers answer the question. Say them in a sentence, or use KPI
  tiles when they are the headline of a report.
- The user needs exact values to scan or copy. Use a Markdown table.
- The data or the UI details are invented. Gather the real data, or read the
  real component and its styles, first; never fill a chart with made-up
  numbers or present a guessed UI as the real one.
- A standard flowchart, sequence, state, or ER diagram covers it with no extra
  annotation. Use a Mermaid code block.
- The same content was already drawn earlier in the conversation and has not
  changed.

One visualization per reply is the norm; use two only when they answer
different questions. The visual supports your answer and never replaces it:
lead with a sentence that states the takeaway, then the visualization, then
any next steps.

| Need                                                 | Use                     |
| ---------------------------------------------------- | ----------------------- |
| A fact or a few numbers                              | A sentence              |
| Exact values to scan or copy                         | Markdown table          |
| Standard flowchart, sequence, state, or ER diagram   | Mermaid code block      |
| One status line, single metric, or progress bar      | `<json-render>` is fine |
| Any chart, plot, KPI dashboard, or annotated diagram | `<droid-visualization>` |
| A UI component, screen, or before and after design   | `<droid-visualization>` |
| A timeline, plan, or visual comparison of options    | `<droid-visualization>` |

## 2. Output contract

Write the tag in your reply text, on its own lines, or in a shared-folder doc
(section 2b), **not** inside a code fence and **not** in any other file:

```text
One or two sentences with the takeaway.

<droid-visualization>
<div id="latency-by-region" class="vis-card">
  ...markup...
</div>
<script>
  ...optional code...
</script>
</droid-visualization>

Anything the user should do next.
```

Rules for the fragment:

- Start with one root element that has a unique, descriptive `id`. `<style>`
  and `<script>` elements may follow it.
- No `<!doctype>`, `<html>`, `<head>`, or `<body>`; the host provides them.
- **No network.** No `src`/`href` pointing at URLs, no CDN scripts, no
  `fetch`/XHR/WebSocket, no web fonts, no iframes. Images must be `data:` URIs.
  The sandbox blocks all of these, so the visualization would break.
- Embed the data as a JSON literal in the script (`const data = [...]`). Parse
  CSV yourself before writing the reply.
- Links do not navigate and forms do not submit, so do not rely on them.
- Attach event handlers with `addEventListener` in a `<script>`. Inline
  handler attributes (`onclick="..."`), `javascript:` URLs, and scripts
  created at runtime are blocked.
- Keep the fragment focused and under roughly 30 KB. Aggregate first; do not
  paste thousands of raw points.
- Each visualization runs in its own isolated frame, so names never collide.
- Do not echo the fragment in prose, and do not wrap it in backticks.

To use D3 v7, add this exact marker before any script that calls `d3`:

```html
<script data-runtime="d3"></script>
```

Plain HTML, CSS, and inline SVG need no runtime. Prefer them for KPI tiles,
tables, badges, and simple static diagrams.

## 2b. In shared-folder docs

Markdown docs in a workstream's shared folder (plans, specs, reports, design
discussions) draw the same tag in the desktop and web Files pane.

Write the tag in the doc body as its own top-level block, with a blank line
before the opening tag and after the closing tag.

## 3. Choose the visual from the question

| Question                                         | Chart                                               | Notes                                      |
| ------------------------------------------------ | --------------------------------------------------- | ------------------------------------------ |
| Which is biggest; how do items rank?             | Horizontal bars, sorted descending                  | One color, values at the bar ends          |
| Which one stands out?                            | Bars filled with `vis.highlight`                    | The key mark in slot 1, the rest recede    |
| How did it change over time?                     | Line (6+ points) or columns (a few periods)         | Time on x, left to right                   |
| What changed between two states?                 | Dumbbell or slope chart                             | Grouped bars if there are 3 groups or less |
| What is it made of?                              | 100% stacked bar, or a donut with 6 slices or fewer | The donut center shows the total           |
| How did the mix change over time?                | Stacked columns or stacked area                     | Largest, steadiest series at the base      |
| How are values spread?                           | Histogram, or a dot plot for under ~50 points       | Box plots to compare groups                |
| Do two measures move together?                   | Scatter                                             | Label outliers directly                    |
| Where does it concentrate across two dimensions? | Heatmap on the accent ramp                          | Add a low-to-high legend                   |
| What are the headline numbers?                   | KPI tiles with deltas                               | A sparkline only when the trend matters    |
| How far along against a target?                  | A bar with a target line                            | Not a gauge                                |
| How does the system fit together?                | SVG diagram with the kit classes                    | Mermaid for standard diagram types         |
| What happens when?                               | Timeline on a time axis, or a lane per owner        | Mark today and the key milestone           |
| What does this UI look like, or how would it?    | HTML/CSS mockup, current and proposed stacked       | Section 4, UI mockups                      |
| Which option should we pick?                     | Comparison grid, options as columns                 | Badges for pass/fail, one recommendation   |

Avoid pies with more than 6 slices, dual y axes, 3D, radar charts, gauges, word
clouds, and lines or areas drawn across unordered categories.

## 4. Design rules

Charts read as engineered instrumentation: a precise readout an engineer
trusts, not a marketing dashboard. The plot is the signal; axes, grid, and
legend recede.

### Lead with the takeaway

- The title states the finding ("EU p95 doubled after the May 14 deploy"), not
  the metric name ("Latency by region"). The subtitle carries units, time
  range, and source.
- Make the one thing to notice the most prominent mark: fill it with
  `vis.highlight`, or annotate it with a short label (a deploy marker, a
  regression, an outlier). Everything else recedes.
- Annotate sparingly: one or two short labels next to the marks, never a
  callout box.

### Keep scales honest

- Bars and areas start at zero. A line may start above zero when the change is
  the point, with the axis labeled.
- Sort categories by value unless they have a natural order (time, version,
  severity, size bucket).
- Small multiples share one scale and one unit.
- Use a log scale only when values span orders of magnitude, and say so in the
  subtitle.

### Color

- Never hardcode a color; use the theme variables.
- Use hue only when it encodes a dimension the layout does not already show. A
  single sorted bar series uses one color (slot 1), never a rainbow.
- Multiple series use slots 1..N in order, and an entity keeps its color across
  every chart in the reply.
- More than 7 categories: show the top 6 and roll the rest into "Other" (slot
  10).
- Ordered values (intensity, buckets, ranks) use the accent ramp
  (`--vis-accent-1`…`5` or `vis.ramp(n)`), never series slots.
- Slots 11 and 12 mean bad/down and good/up; use them only for that meaning.
  `--vis-success`, `--vis-warning`, and `--vis-error` are for status badges,
  never chart decoration.
- Never encode by color alone: label lines, put values on bars, or add a
  legend.

### Labels and numbers

- Label directly: values at the bar ends (up to about 12 bars) and series names
  at the end of each line (3 series or fewer). Otherwise add a legend below the
  plot, never between the title and the plot.
- Keep about 5 ticks per axis; `vis.axis` picks the count from the space.
- Format numbers for reading: `vis.format.compact` (12.8k), 2–3 significant
  digits, and units once in the subtitle instead of on every tick.
- Never rotate labels. With long category names, use horizontal bars and
  `maxLabelChars` (the full name becomes a tooltip).
- Put a `data-tooltip` with the exact value and unit on every mark.

### Density and layout

- Size to the content: about 28px per bar row, 200–260px for a line or column
  chart, and under about 480px tall overall.
- It must read in a 500px-wide chat column. Leave left margin for the longest
  (truncated) label and right margin for end labels.
- Dashboards: a KPI row first, then at most two charts. Use `vis-grid` for
  small multiples.
- 11–12px for axes, values, and legends; 12px titles. No gradients, glows,
  shadows, 3D, or animation.

### Chart anatomy

- **Bars:** 2px radius and a 1px baseline. Separate stacked segments with a 1px
  `--vis-surface` stroke, in stable slot order with the largest at the base.
- **Lines:** 1px, with emphasis from hue and labels, never a thicker stroke.
  Show 2px points only for sparse data.
- **Areas:** the line plus the same color at 12–16% opacity.
- **Donuts:** the total in the center, 6 slices plus Other at most, and a thin
  `--vis-surface` stroke between slices.
- **Heatmaps:** 2px-radius cells with a small gap, the accent ramp, and a
  low-to-high legend.
- **KPI tiles:** label, value, and a delta colored by meaning with `vis-up` or
  `vis-down` (a latency drop is `vis-up`).
- **No data:** a `vis-empty` message, never a blank plot.

### Diagrams

- Flow left to right or top to bottom on a grid, with about 10 nodes at most;
  split bigger systems into two diagrams.
- Nodes are `vis-node` rounded rectangles. Mark the focus node with
  `vis-node-active` and optional parts with `vis-node-optional`.
- Edges are 1px, straight or with 90° bends, with small filled arrowheads and a
  label on every edge. Show the primary path with `vis-edge-primary`, never a
  thicker line.
- Compute node positions in script for anything non-trivial, and size the
  `viewBox` to fit.

### UI mockups

- Read the real source first: the component, its styles, the tokens it uses,
  and its copy (locale files when the UI is translated). Copy structure, sizes,
  spacing, radius, and font sizes from the code, and name the source file in
  your reply.
- Build with plain HTML and CSS; no runtime is needed. Scope styles under the
  root `id` (`#card-radius .card { ... }`).
- Colors still come from theme variables: `--vis-surface` and
  `--vis-surface-raised` for surfaces, `--vis-border*` for edges, `--vis-text*`
  for text, `--vis-accent` with `--vis-accent-ink` text for primary actions,
  and `--vis-code-bg` for code. Literal pixel values for sizes, spacing, and
  radius are fine.
- For a proposed change, stack the current and proposed versions at the same
  width, each under a short label that names the difference
  ("Current · 4px radius"). Change only what the proposal changes.
- Show states (default, hover, focus, disabled, empty, error) side by side
  instead of relying on hover. To show responsive behavior, render the narrow
  and wide versions explicitly.
- Icons are simple inline SVG or a text glyph; never icon fonts or external
  images.
- The mockup is static: buttons do nothing, links do not navigate, and inputs
  should be `readonly`. Say in your reply which parts are approximate.

## 5. Frame environment

- Width is the chat column or the doc column (roughly 500–900 px) and can
  change. Read the width with `vis.width(el)` and redraw with
  `vis.onResize(draw)`.
- Height grows to fit the content automatically. Never set `height: 100vh` or
  fix the body height.
- The background is transparent over the chat. Wrap charts in `.vis-card` to get
  the standard surface.
- Colors and fonts follow the user's theme and appearance settings (accent,
  palette, fonts), and switch live. Colors expressed as CSS variables update on
  their own. If you resolve a color to a literal (canvas, `vis.ramp`,
  `vis.resolveColor`), redraw in `vis.onThemeChange(draw)`.

## 6. Theme variables

Use these variables in CSS or in `.style(...)`:

| Variable                                                    | Use                                            |
| ----------------------------------------------------------- | ---------------------------------------------- |
| `--vis-text`, `--vis-text-secondary`, `--vis-text-tertiary` | Text, labels, axes                             |
| `--vis-surface`, `--vis-surface-raised`, `--vis-hover`      | Card, tooltip, hover fills                     |
| `--vis-border`, `--vis-border-inner`, `--vis-border-strong` | Card edge, gridlines/dividers, node outlines   |
| `--vis-accent`                                              | The user's accent, for the one thing to notice |
| `--vis-accent-ink`                                          | Text and icons on an accent fill               |
| `--vis-code-bg`                                             | Code and monospace blocks                      |
| `--vis-success`, `--vis-warning`, `--vis-error`             | Status only, never decoration                  |
| `--vis-slot-1` … `--vis-slot-12`                            | Chart series colors (slot 1 can be the accent) |
| `--vis-rest`                                                | Quiet neutral for marks that should recede     |
| `--vis-accent-1` … `--vis-accent-5`                         | Accent ramp, light to full, for ordered data   |
| `--vis-font-sans`                                           | Font stack                                     |

In SVG built with D3, set colors with `.style("fill", vis.color(1))` or a class
such as `vis-fill-1`. Presentation attributes like `fill="var(...)"` are not
reliable.

## 7. Kit classes

- Layout: `vis-card`, `vis-stack` (vertical, 8px gap), `vis-row` (wrapping
  row), `vis-grid` (responsive tiles).
- Text: `vis-title`, `vis-subtitle`, `vis-muted`, `vis-faint`, `vis-num`
  (tabular digits, right-aligned in tables; use it only for numbers stacked
  in a column).
- KPIs: `vis-kpi-label`, `vis-kpi-value`, `vis-up` (good), `vis-down` (bad).
- Charts: `vis-chart` (on the `<svg>`), `vis-axis`, `vis-gridlines` (group from
  a D3 axis with long ticks) or `vis-gridline` (single line).
- Legend: `vis-legend` > `vis-legend-item` > `vis-swatch` with
  `style="--swatch: var(--vis-slot-2)"` plus a label, or `vis.legend(...)`.
- Tables: `vis-table`, with `vis-num` on numeric cells.
- Badges: `vis-badge`, `vis-badge-success`, `vis-badge-warning`,
  `vis-badge-error`.
- Diagrams (SVG): `vis-node`, `vis-node-active`, `vis-node-optional`,
  `vis-node-label`, `vis-edge`, `vis-edge-primary`, `vis-edge-optional`,
  `vis-edge-label`, `vis-arrowhead`.
- Series utilities: `vis-fill-N`, `vis-stroke-N`, `vis-bg-N` for N = 1–12.
- States: `vis-empty` for "no data" messages.

## 8. `window.vis` helpers

| Helper                                                | Returns / does                                                                                                                                                                                                                                                                                    |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `vis.plot(target, { height, margin })`                | Needs D3. Clears `target`, appends a sized `svg.vis-chart`, and returns `{ svg, g, width, height, margin }` where `g` is the translated plot area. Default height 240, margin `{ top: 8, right: 8, bottom: 24, left: 40 }`.                                                                       |
| `vis.axis(plot, side, scale, options)`                | Needs D3. Draws a kit-styled axis on `"left"`, `"bottom"`, `"top"`, or `"right"` with a tick count fitted to the space and compact number labels. Options: `grid` (faint gridlines), `format`, `ticks`, `maxLabelChars`, `baseline: false`. Category labels on a horizontal axis thin out to fit. |
| `vis.highlight(match, { slot, rest })`                | Fill accessor: slot 1 for marks where `match(d, i)` is true, `--vis-rest` for the others. Use with `.style("fill", vis.highlight(...))`.                                                                                                                                                          |
| `vis.legend(target, items)`                           | Appends a kit legend to `target` (replacing an earlier one). Items: `{ label, slot }` or `{ label, color }`.                                                                                                                                                                                      |
| `vis.color(n)`                                        | `"var(--vis-slot-n)"` for styles                                                                                                                                                                                                                                                                  |
| `vis.resolveColor(n)`, `vis.token(name)`              | Literal `#rrggbb` colors for canvas, D3 interpolation, or computed use                                                                                                                                                                                                                            |
| `vis.ramp(n)`                                         | `n` literal accent-ramp colors, light to full, for ordered or binned values (heatmaps, buckets, choropleths)                                                                                                                                                                                      |
| `vis.ticks(length, spacing)`                          | A tick count for an axis `length` px long (default spacing 80px)                                                                                                                                                                                                                                  |
| `vis.width(elOrSelector)`                             | Current pixel width                                                                                                                                                                                                                                                                               |
| `vis.onResize(fn)`                                    | Calls `fn(width)` when the frame width changes                                                                                                                                                                                                                                                    |
| `vis.theme()`, `vis.onThemeChange(fn)`                | Current theme, and a listener called on theme or appearance changes                                                                                                                                                                                                                               |
| `vis.format.number/compact/percent(v)`                | Locale formatting (`percent` takes a ratio)                                                                                                                                                                                                                                                       |
| `vis.tooltip.show(event, text)`, `vis.tooltip.hide()` | Manual tooltip control                                                                                                                                                                                                                                                                            |

Any element with a `data-tooltip="..."` attribute gets a hover tooltip
automatically; use `\n` for extra lines. Script errors appear as a visible
notice in the frame, so check the logic before sending.

## 9. Examples

KPI tiles (no runtime):

```html
<droid-visualization>
  <div id="release-health" class="vis-grid">
    <div class="vis-card">
      <div class="vis-kpi-label">Crash-free sessions</div>
      <div class="vis-kpi-value">99.6%</div>
      <div class="vis-up">+0.4 pts vs 1.8</div>
    </div>
    <div class="vis-card">
      <div class="vis-kpi-label">p95 startup</div>
      <div class="vis-kpi-value">1.9 s</div>
      <div class="vis-down">+220 ms vs 1.8</div>
    </div>
  </div>
</droid-visualization>
```

Ranked bars with the leader highlighted:

```html
<droid-visualization>
  <div id="slowest-tests" class="vis-card">
    <p class="vis-title">session.e2e.ts is 53% slower than the next file</p>
    <p class="vis-subtitle">Median wall time over 20 CI runs, seconds</p>
    <div id="slowest-tests-plot"></div>
  </div>
  <script data-runtime="d3"></script>
  <script>
    const data = [
      { name: 'session.e2e.ts', value: 48.2 },
      { name: 'daemon.test.ts', value: 31.5 },
      { name: 'mcp-server-registry.test.ts', value: 19.8 },
      { name: 'auth.test.ts', value: 12.4 },
    ].sort((a, b) => b.value - a.value);
    function draw() {
      const plot = vis.plot('#slowest-tests-plot', {
        height: 28 * data.length,
        margin: { top: 0, right: 48, bottom: 0, left: 150 },
      });
      plot.svg
        .attr('role', 'img')
        .attr('aria-label', 'session.e2e.ts is slowest at 48.2 seconds');
      const y = d3
        .scaleBand()
        .domain(data.map((d) => d.name))
        .range([0, plot.height])
        .padding(0.3);
      const x = d3
        .scaleLinear()
        .domain([0, d3.max(data, (d) => d.value)])
        .range([0, plot.width]);
      vis.axis(plot, 'left', y, { maxLabelChars: 22 });
      plot.g
        .selectAll('rect')
        .data(data)
        .join('rect')
        .attr('y', (d) => y(d.name))
        .attr('height', y.bandwidth())
        .attr('width', (d) => x(d.value))
        .attr('rx', 2)
        .style(
          'fill',
          vis.highlight((d) => d.name === 'session.e2e.ts')
        )
        .attr('data-tooltip', (d) => `${d.name}\n${d.value} s`);
      plot.g
        .selectAll('text.value')
        .data(data)
        .join('text')
        .attr('class', 'value vis-num')
        .attr('x', (d) => x(d.value) + 6)
        .attr('y', (d) => y(d.name) + y.bandwidth() / 2)
        .attr('dy', '0.35em')
        .text((d) => `${d.value} s`);
    }
    draw();
    vis.onResize(draw);
  </script>
</droid-visualization>
```

Multi-series line with direct labels and an annotation:

```html
<droid-visualization>
  <div id="p95-latency" class="vis-card">
    <p class="vis-title">EU p95 latency doubled after the May 14 deploy</p>
    <p class="vis-subtitle">p95 request latency by region, ms, May 6–19</p>
    <div id="p95-latency-plot"></div>
  </div>
  <script data-runtime="d3"></script>
  <script>
    const days = d3.timeDay.range(new Date(2025, 4, 6), new Date(2025, 4, 20));
    const series = [
      {
        name: 'EU',
        values: [
          182, 190, 176, 181, 188, 179, 184, 185, 371, 365, 380, 372, 368, 375,
        ],
      },
      {
        name: 'US',
        values: [
          151, 148, 155, 149, 152, 150, 147, 153, 150, 149, 154, 151, 148, 150,
        ],
      },
    ];
    const deploy = new Date(2025, 4, 14);
    function draw() {
      const plot = vis.plot('#p95-latency-plot', {
        height: 220,
        margin: { top: 8, right: 40, bottom: 24, left: 40 },
      });
      plot.svg
        .attr('role', 'img')
        .attr('aria-label', 'EU p95 rose from about 180 to 370 ms on May 14');
      const x = d3.scaleTime().domain(d3.extent(days)).range([0, plot.width]);
      const y = d3
        .scaleLinear()
        .domain([0, d3.max(series, (s) => d3.max(s.values))])
        .nice()
        .range([plot.height, 0]);
      vis.axis(plot, 'left', y, { grid: true });
      vis.axis(plot, 'bottom', x, { format: d3.timeFormat('%b %d') });
      const line = d3
        .line()
        .x((_, i) => x(days[i]))
        .y((v) => y(v));
      series.forEach((s, i) => {
        plot.g
          .append('path')
          .datum(s.values)
          .attr('d', line)
          .style('fill', 'none')
          .style('stroke', vis.color(i + 1))
          .style('stroke-width', '1px');
        plot.g
          .append('text')
          .attr('class', 'vis-num')
          .attr('x', plot.width + 6)
          .attr('y', y(s.values[s.values.length - 1]))
          .attr('dy', '0.35em')
          .style('fill', vis.color(i + 1))
          .text(s.name);
      });
      plot.g
        .append('line')
        .attr('x1', x(deploy))
        .attr('x2', x(deploy))
        .attr('y2', plot.height)
        .style('stroke', 'var(--vis-text-tertiary)')
        .style('stroke-dasharray', '3 3');
      plot.g
        .append('text')
        .attr('class', 'vis-num')
        .attr('x', x(deploy) - 4)
        .attr('y', 10)
        .style('text-anchor', 'end')
        .text('deploy');
    }
    draw();
    vis.onResize(draw);
  </script>
</droid-visualization>
```

UI mockup comparing the current and proposed versions (no runtime):

```html
<droid-visualization>
  <div id="card-radius" class="vis-stack">
    <div class="vis-stack">
      <p class="vis-subtitle">Current · 4px radius</p>
      <div class="card" style="border-radius: 4px">
        <input readonly value="Refactor the session sidebar" />
        <button style="border-radius: 4px">Send</button>
      </div>
    </div>
    <div class="vis-stack">
      <p class="vis-subtitle">Proposed · 12px radius, pill button</p>
      <div class="card" style="border-radius: 12px">
        <input readonly value="Refactor the session sidebar" />
        <button style="border-radius: 999px">Send</button>
      </div>
    </div>
  </div>
  <style>
    #card-radius {
      gap: 16px;
    }
    #card-radius .vis-subtitle {
      margin: 0;
    }
    #card-radius .card {
      display: flex;
      gap: 8px;
      align-items: center;
      padding: 8px 12px;
      background: var(--vis-surface);
      border: 1px solid var(--vis-border-strong);
    }
    #card-radius input {
      flex: 1;
      font: inherit;
      font-size: 13px;
      color: var(--vis-text);
      background: none;
      border: 0;
      outline: none;
    }
    #card-radius button {
      padding: 4px 10px;
      font: inherit;
      font-size: 12px;
      color: var(--vis-accent-ink);
      background: var(--vis-accent);
      border: 0;
    }
  </style>
</droid-visualization>
```

For stacked columns, build layers with `d3.stack()`, fill each layer with
`vis.color(i + 1)`, add a 1px `--vis-surface` stroke between segments, and call
`vis.legend(card, keys.map((label, i) => ({ label, slot: i + 1 })))`. For a
heatmap, map values onto `vis.ramp(5)` with `d3.scaleQuantize()` and redraw in
`vis.onThemeChange(draw)`, since the ramp colors are literals.

## 10. Before you send

- The data and UI details come from real sources, and a sentence before the
  visualization states the takeaway.
- The visual answers the question (section 3), and a chart's title is the
  finding, not the metric name.
- Bars start at zero and categories are sorted unless their order is natural.
- Color encodes something: one color for a single series, slots in order for
  several, the accent ramp for ordered values, and no hardcoded colors.
- Labels are direct where possible, numbers are formatted, and every mark has a
  tooltip.
- It reads at 500px wide and redraws on resize (and on theme change if it uses
  literal colors).
- The fragment has one root with an `id`, no external URLs or document tags,
  and the D3 marker if and only if the code uses `d3`.
- The tag is not inside a code fence, and the reply contains only the
  visualizations the user needs (usually one).
- In a doc, the tag is its own top-level block (section 2b).
