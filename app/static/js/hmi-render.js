/**
 * pyPLCHMI graphic renderer – shared by the designer and the runtime viewer.
 *
 * Turns a layout document (see app/dashboards/layout.py) into SVG nodes and
 * applies live PLC values to them.  All user-supplied strings are inserted
 * with textContent / setAttribute only, never as markup.
 *
 * Public API (window.HMIRender):
 *   renderLayout(svg, layout, ctx)        -> {nodes: {id: <g>}, layer: <g>}
 *   createNode(element, ctx)              -> <g>
 *   applyValues(nodes, layout, values, ctx)
 *   urlFor(template, id)                  -> URL with the trailing /0 replaced
 *
 * ctx = {points: {id: pointMeta}, urls: {asset: "/assets/0/file", ...},
 *        designer: bool, icons: {"outline/home": shape}, loadIcon(style, name)?}
 *
 * Visibility: elements with vis = "hidden" or vis = "tag" get the class
 * "hmi-vis-off" while they are hidden; the runtime CSS hides them, the
 * designer only dims them.  applyValues() evaluates the tag rule
 * (visPoint, visOp, visValue) on every update.
 */
(function () {
  "use strict";

  const NS = "http://www.w3.org/2000/svg";

  /**
   * Replace the placeholder id 0 in a URL template built by url_for(..., id=0).
   * @param {string} template e.g. "/assets/0/file"
   * @param {number|string} id Real id.
   * @returns {string}
   */
  function urlFor(template, id) {
    return template.replace(/\/0(?=\/|$)(?!.*\/0(?=\/|$))/, "/" + encodeURIComponent(id));
  }

  /**
   * Create an SVG element with attributes.
   * @param {string} tag Element name.
   * @param {Object} [attrs] Attributes (null/undefined values are skipped).
   * @param {Element} [parent] Optional parent to append to.
   * @returns {SVGElement}
   */
  function svgEl(tag, attrs, parent) {
    const node = document.createElementNS(NS, tag);
    if (attrs) {
      Object.entries(attrs).forEach(([k, v]) => {
        if (v !== null && v !== undefined) node.setAttribute(k, v);
      });
    }
    if (parent) parent.appendChild(node);
    return node;
  }

  /** @returns {string} SVG fill/stroke value ("none" for transparent). */
  function paint(color) {
    return !color || color === "transparent" ? "none" : color;
  }

  const FONTS = { sans: "system-ui, Segoe UI, Arial, sans-serif", mono: "ui-monospace, Consolas, monospace", serif: "Georgia, serif" };

  /**
   * Add a multi-line <text> node.
   * @param {Element} parent Parent group.
   * @param {string} text Text (\n separates lines).
   * @param {Object} o Options {x, y, size, color, anchor, bold, italic, font, baseline}.
   * @returns {SVGTextElement}
   */
  function addText(parent, text, o) {
    const t = svgEl("text", {
      x: o.x, y: o.y, "font-size": o.size, fill: paint(o.color), "text-anchor": o.anchor || "middle",
      "font-weight": o.bold ? "700" : "400", "font-style": o.italic ? "italic" : "normal",
      "font-family": FONTS[o.font || "sans"], "dominant-baseline": o.baseline || "auto",
    }, parent);
    const lines = String(text).split("\n");
    if (lines.length === 1) {
      t.textContent = lines[0];
    } else {
      lines.forEach((line, i) => {
        const span = svgEl("tspan", { x: o.x, dy: i === 0 ? 0 : "1.2em" }, t);
        span.textContent = line || " ";
      });
    }
    return t;
  }

  /**
   * Draw the optional label of a rect/ellipse/symbol.
   * @param {Element} g Element group.
   * @param {Object} e Element.
   */
  function addLabel(g, e) {
    if (!e.label || e.labelPos === "none") return;
    const size = e.labelSize || 16;
    let y = e.h / 2, baseline = "central";
    if (e.labelPos === "top") { y = -size * 0.4; baseline = "auto"; }
    if (e.labelPos === "bottom") { y = e.h + size * 1.1; baseline = "auto"; }
    const t = addText(g, e.label, { x: e.w / 2, y: y, size: size, color: e.labelColor, bold: true, baseline: baseline });
    t.classList.add("hmi-label-text");
  }

  /** @returns {string} "x,y x,y ..." for a polyline. */
  function pointsAttr(points) {
    return points.map((p) => p[0] + "," + p[1]).join(" ");
  }

  /**
   * Text shown in a value box while no live value is available.
   * @param {Object} e Value element.
   * @param {Object} ctx Render context.
   * @returns {string}
   */
  function valuePlaceholder(e, ctx) {
    const p = e.point && ctx.points[e.point];
    if (!p) return (e.prefix || "") + (ctx.designer ? "⟨no tag⟩" : "—");
    return (e.prefix || "") + (ctx.designer ? "⟨" + p.label + "⟩" : "—");
  }

  /** Average advance of one monospace character, in font-size units (Consolas 0.55, SF Mono/Menlo 0.6). */
  const MONO_CHAR = 0.6;

  /**
   * Shorten a text so that it fits in a value box (monospace font) and end it with "…".
   * The full text stays available in the element's tooltip.
   * @param {string} text Text.
   * @param {Object} e Value element (w, size).
   * @returns {string}
   */
  function fitValueText(text, e) {
    const s = String(text);
    const room = Math.max(0, (e.w || 0) - 16);  // 8 units of padding on each side
    const max = Math.floor(room / ((e.size || 16) * MONO_CHAR));
    const chars = Array.from(s);  // count code points, not UTF-16 units
    if (chars.length <= max) return s;
    return max <= 1 ? "…" : chars.slice(0, max - 1).join("") + "…";
  }

  /** Comparison operators of the value colour rules (``colorRules``) that need a number. */
  const NUMERIC_RULE_OPS = new Set(["between", "lt", "le", "gt", "ge"]);
  const TRUE_WORDS = ["1", "true", "on", "yes"], FALSE_WORDS = ["0", "false", "off", "no"];

  /**
   * Colour rules of a value element.  Screens saved before the rule table had
   * one alarm range (``lo`` / ``hi`` / ``alarmColor``); it is read as two rules.
   * @param {Object} e Value element.
   * @returns {Array<Object>} Rules {op, value, to, color, bg, frame, blink}; the first match wins.
   */
  function colorRules(e) {
    if (Array.isArray(e.colorRules)) return e.colorRules;
    const rules = [];
    const color = e.alarmColor || "#e74c3c";
    if (e.lo !== null && e.lo !== undefined && e.lo !== "") rules.push({ op: "lt", value: Number(e.lo), color: color, bg: "none", frame: true, blink: false });
    if (e.hi !== null && e.hi !== undefined && e.hi !== "") rules.push({ op: "gt", value: Number(e.hi), color: color, bg: "none", frame: true, blink: false });
    return rules;
  }

  /**
   * Tell whether a live value satisfies one colour rule.
   * Numeric conditions use the tag value as a number; "=", "≠" and "contains"
   * compare numbers as numbers and anything else as text (trimmed, ignoring
   * case – the raw value or the displayed text, e.g. a BOOL's "Text when TRUE").
   * @param {Object} r Rule.
   * @param {{value:*, display:string}} v Live value.
   * @returns {boolean}
   */
  function ruleMatches(r, v) {
    const val = v.value;
    if (val === null || val === undefined) return false;
    if (NUMERIC_RULE_OPS.has(r.op)) {
      const n = typeof val === "boolean" ? (val ? 1 : 0) : typeof val === "number" ? val : parseFloat(val);
      if (Number.isNaN(n)) return false;
      const a = r.value === null || r.value === undefined || r.value === "" ? NaN : Number(r.value);
      if (r.op === "between") {
        const b = r.to === null || r.to === undefined || r.to === "" ? NaN : Number(r.to);
        if (Number.isNaN(a) && Number.isNaN(b)) return false;
        const lo = Number.isNaN(a) ? -Infinity : Number.isNaN(b) ? a : Math.min(a, b);
        const hi = Number.isNaN(b) ? Infinity : Number.isNaN(a) ? b : Math.max(a, b);
        return n >= lo && n <= hi;
      }
      if (Number.isNaN(a)) return false;
      return { lt: n < a, le: n <= a, gt: n > a, ge: n >= a }[r.op];
    }
    const want = String(r.value === null || r.value === undefined ? "" : r.value).trim().toLowerCase();
    const shown = String(v.display === undefined || v.display === null ? "" : v.display).trim().toLowerCase();
    let eq;
    if (typeof val === "number") {
      const b = want === "" ? NaN : Number(want);
      eq = (!Number.isNaN(b) && Math.abs(val - b) <= 1e-9 * Math.max(1, Math.abs(b))) || shown === want;
    } else if (typeof val === "boolean") {
      eq = (TRUE_WORDS.includes(want) && val) || (FALSE_WORDS.includes(want) && !val) || shown === want;
    } else {
      eq = String(val).trim().toLowerCase() === want || shown === want;
    }
    if (r.op === "eq") return eq;
    if (r.op === "ne") return !eq;
    if (r.op === "contains") {
      if (want === "") return false;
      return String(val).toLowerCase().includes(want) || shown.includes(want);
    }
    return false;
  }

  /**
   * First colour rule matching a value.
   * @param {Object} e Value element.
   * @param {Object} v Live value.
   * @returns {?Object} The rule, or null.
   */
  function matchColorRule(e, v) {
    return colorRules(e).find((r) => ruleMatches(r, v)) || null;
  }

  /**
   * Scale a list of sizes (row heights / column widths) to a total.
   * Missing or invalid lists give equal sizes; the stored sizes are relative,
   * so resizing the whole table with its handles keeps the proportions.
   * @param {?number[]} list Stored sizes.
   * @param {number} n Number of rows/columns.
   * @param {number} total Total size (element height/width).
   * @returns {number[]}
   */
  function scaleSizes(list, n, total) {
    const ok = Array.isArray(list) && list.length === n && list.every((v) => typeof v === "number" && v > 0);
    const src = ok ? list : Array(n).fill(1);
    const sum = src.reduce((a, b) => a + b, 0);
    return src.map((v) => (v / sum) * total);
  }

  /**
   * Row heights and column widths of a table in its own (unrotated) coordinates.
   * @param {Object} e Table element.
   * @returns {{rows: number[], cols: number[], y: number[], x: number[]}} Sizes and start offsets (x/y have n+1 entries).
   */
  function tableSizes(e) {
    const rows = Math.max(1, e.rows || 1), cols = Math.max(1, e.cols || 1);
    const rh = scaleSizes(e.rowH, rows, e.h), cw = scaleSizes(e.colW, cols, e.w);
    /** @returns {number[]} Start offsets (running sums, n+1 entries). */
    const acc = (arr) => arr.reduce((out, v) => { out.push(out[out.length - 1] + v); return out; }, [0]);
    return { rows: rh, cols: cw, y: acc(rh), x: acc(cw) };
  }

  /**
   * Formatting of one cell: table defaults, header row, then the cell's own overrides.
   * @param {Object} e Table element.
   * @param {number} r Row.
   * @param {number} c Column.
   * @returns {{size:number, color:string, bg:?string, align:string, bold:boolean, italic:boolean}}
   */
  function cellFormat(e, r, c) {
    const head = !!e.header && r === 0;
    const own = (Array.isArray(e.cellStyle) && Array.isArray(e.cellStyle[r]) && e.cellStyle[r][c]) || {};
    /** @returns {*} The cell's own value of k, else dflt. */
    const pick = (k, dflt) => (own[k] === undefined || own[k] === null ? dflt : own[k]);
    return {
      size: pick("size", e.size || 14),
      color: pick("color", head ? (e.headerColor || e.color) : e.color),
      bg: pick("bg", null),
      align: pick("align", e.align || "start"),
      bold: pick("bold", head || !!e.bold),
      italic: pick("italic", false),
      borderWidth: pick("borderWidth", null),  // own frame of the cell (null = table grid only)
      borderColor: pick("borderColor", null),
    };
  }

  /**
   * Tag bound to a table cell.
   * @returns {?{point:number, colorRules:Array}}
   */
  function cellTag(e, r, c) {
    const t = Array.isArray(e.cellTags) && Array.isArray(e.cellTags[r]) ? e.cellTags[r][c] : null;
    return t && t.point ? t : null;
  }

  /**
   * Text shown in a table cell.  For a cell bound to a tag the cell text is a
   * template: "{value}" is replaced by the live value (without "{value}" the
   * value follows the text).
   * @param {Object} e Table element.
   * @param {number} r Row.
   * @param {number} c Column.
   * @param {Object} ctx Render context.
   * @param {?Object} v Live value of the cell's tag.
   * @returns {string}
   */
  function cellText(e, r, c, ctx, v) {
    const cells = Array.isArray(e.cells) ? e.cells : [];
    const text = cells[r] && cells[r][c] !== undefined && cells[r][c] !== null ? String(cells[r][c]) : "";
    const tag = cellTag(e, r, c);
    if (!tag) return text;
    const p = ctx && ctx.points ? ctx.points[tag.point] : null;
    let val;
    if (v) val = v.quality !== "good" ? "ERR" : String(v.display === undefined || v.display === null ? v.value : v.display);
    else val = ctx && ctx.designer ? "⟨" + (p ? p.label : "?") + "⟩" : "—";
    if (text.includes("{value}")) return text.split("{value}").join(val);
    if (!text) return val;
    return /\s$/.test(text) ? text + val : text + " " + val;
  }

  /**
   * Cut a cell text to its column width.
   * @returns {string}
   */
  function fitCellText(raw, width, size) {
    const maxChars = Math.max(1, Math.floor((width - 8) / (size * 0.55)));
    const chars = Array.from(String(raw).replace(/\n/g, " "));
    return chars.length > maxChars ? chars.slice(0, Math.max(1, maxChars - 1)).join("") + "…" : chars.join("");
  }

  /**
   * Draw the cells of a table element.
   * @param {Element} g Element group.
   * @param {Object} e Table element {rows, cols, cells, rowH, colW, cellStyle, cellTags, header, …}.
   * @param {Object} ctx Render context.
   */
  function drawTable(g, e, ctx) {
    const rows = Math.max(1, e.rows || 1), cols = Math.max(1, e.cols || 1);
    const sz = tableSizes(e);
    const bw = e.borderWidth === undefined ? 1 : e.borderWidth;
    svgEl("rect", { class: "hmi-table-bg", width: e.w, height: e.h, fill: paint(e.bg) }, g);
    if (e.header) svgEl("rect", { class: "hmi-table-head", width: e.w, height: sz.rows[0], fill: paint(e.headerBg) }, g);
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const f = cellFormat(e, r, c);
        const tag = cellTag(e, r, c);
        const x0 = sz.x[c], y0 = sz.y[r], cw = sz.cols[c], rh = sz.rows[r];
        if ((f.bg && f.bg !== "none") || tag) {
          const bg = svgEl("rect", { class: "hmi-table-cell-bg", x: x0, y: y0, width: cw, height: rh, fill: paint(f.bg) }, g);
          bg.dataset.row = r;
          bg.dataset.col = c;
        }
        const raw = cellText(e, r, c, ctx, null);
        if (!raw && !tag) continue;
        const text = fitCellText(raw, cw, f.size);
        const x = f.align === "middle" ? x0 + cw / 2 : f.align === "end" ? x0 + cw - 4 : x0 + 4;
        const t = addText(g, text, { x: x, y: y0 + rh / 2, size: f.size, color: f.color,
          anchor: f.align, bold: f.bold, italic: f.italic, font: e.font || "sans", baseline: "central" });
        t.classList.add("hmi-table-text");
        t.dataset.row = r;
        t.dataset.col = c;
        if (tag) {
          t.classList.add("hmi-table-live");
          const p = ctx && ctx.points ? ctx.points[tag.point] : null;
          svgEl("title", {}, t).textContent = p ? p.label + " (" + p.plc + " " + p.address + ")" : raw;
        } else if (text !== raw) {
          svgEl("title", {}, t).textContent = raw;
        }
      }
    }
    if (bw > 0 && e.border !== "none") {
      const d = [];
      for (let c = 1; c < cols; c++) d.push("M" + sz.x[c] + " 0V" + e.h);
      for (let r = 1; r < rows; r++) d.push("M0 " + sz.y[r] + "H" + e.w);
      if (d.length) svgEl("path", { class: "hmi-table-grid", d: d.join(""), fill: "none", stroke: paint(e.border), "stroke-width": bw }, g);
      svgEl("rect", { class: "hmi-table-frame", width: e.w, height: e.h, fill: "none", stroke: paint(e.border), "stroke-width": bw }, g);
    }
    // Cells with their own line thickness / colour get a frame drawn over the grid.
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const f = cellFormat(e, r, c);
        if (f.borderWidth === null && f.borderColor === null) continue;
        const w = f.borderWidth === null ? bw : f.borderWidth;
        const color = f.borderColor === null ? e.border : f.borderColor;
        if (!(w > 0) || !color || color === "none") continue;
        svgEl("rect", { class: "hmi-table-cell-frame", x: sz.x[c], y: sz.y[r], width: sz.cols[c], height: sz.rows[r],
          fill: "none", stroke: paint(color), "stroke-width": w }, g);
      }
    }
  }

  const ICON_SHAPES = new Set(["path", "circle", "ellipse", "rect", "line", "polyline", "polygon"]);

  /** Element type → function(group, element, ctx) drawing it in local coordinates. */
  const DRAW = {
    rect(g, e) {
      svgEl("rect", { class: "hmi-shape", width: e.w, height: e.h, rx: e.rx || 0, fill: paint(e.fill),
        stroke: paint(e.stroke), "stroke-width": e.strokeWidth, "stroke-dasharray": e.dash ? "10 6" : null }, g);
      addLabel(g, e);
    },
    ellipse(g, e) {
      svgEl("ellipse", { class: "hmi-shape", cx: e.w / 2, cy: e.h / 2, rx: e.w / 2, ry: e.h / 2, fill: paint(e.fill),
        stroke: paint(e.stroke), "stroke-width": e.strokeWidth, "stroke-dasharray": e.dash ? "10 6" : null }, g);
      addLabel(g, e);
    },
    line(g, e) {
      svgEl("polyline", { class: "hmi-shape", points: pointsAttr(e.points), fill: "none", stroke: paint(e.stroke),
        "stroke-width": e.strokeWidth, "stroke-linecap": "round", "stroke-linejoin": "round",
        "stroke-dasharray": e.dash ? (e.strokeWidth * 2) + " " + (e.strokeWidth * 1.5) : null }, g);
    },
    pipe(g, e) {
      const common = { points: pointsAttr(e.points), fill: "none", "stroke-linecap": "round", "stroke-linejoin": "round" };
      svgEl("polyline", { ...common, stroke: "#0d1015", "stroke-width": e.strokeWidth + 4 }, g);
      svgEl("polyline", { ...common, class: "hmi-shape", stroke: paint(e.stroke), "stroke-width": e.strokeWidth }, g);
      svgEl("polyline", { ...common, stroke: "rgba(255,255,255,.18)", "stroke-width": Math.max(1, e.strokeWidth * 0.25), transform: "translate(0," + (-e.strokeWidth * 0.2) + ")" }, g);
      svgEl("polyline", { ...common, class: "hmi-flow", stroke: paint(e.flowColor), "stroke-width": Math.max(2, e.strokeWidth * 0.45), "stroke-dasharray": "12 12" }, g);
    },
    text(g, e) {
      if (e.bg && e.bg !== "none") svgEl("rect", { width: e.w, height: e.h, fill: paint(e.bg), rx: 4 }, g);
      const x = e.align === "middle" ? e.w / 2 : e.align === "end" ? e.w - 4 : 4;
      addText(g, e.text, { x: x, y: e.size, size: e.size, color: e.color, anchor: e.align, bold: e.bold, italic: e.italic, font: e.font });
    },
    image(g, e, ctx) {
      if (!e.asset) {
        svgEl("rect", { width: e.w, height: e.h, fill: "#0d1015", stroke: "#8b98a8", "stroke-dasharray": "6 4" }, g);
        addText(g, "image", { x: e.w / 2, y: e.h / 2, size: 14, color: "#8b98a8", baseline: "central" });
        return;
      }
      const par = { contain: "xMidYMid meet", stretch: "none", cover: "xMidYMid slice" }[e.fit] || "xMidYMid meet";
      svgEl("image", { href: urlFor(ctx.urls.asset, e.asset), width: e.w, height: e.h, preserveAspectRatio: par }, g);
    },
    symbol(g, e) {
      const def = (window.HMI_SYMBOLS || {})[e.symbol];
      g.style.setProperty("--sym-line", e.color);
      g.style.setProperty("--sym-accent", def && def.mode === "level" ? e.onColor : e.offColor);
      const inner = svgEl("svg", { class: "hmi-sym", width: e.w, height: e.h, viewBox: "0 0 100 100", preserveAspectRatio: "xMidYMid meet", overflow: "visible" }, g);
      // Trusted constant markup from hmi-symbols.js (never user input).
      inner.innerHTML = def ? def.svg : '<rect x="0" y="0" width="100" height="100" fill="none" stroke="red"/>';
      addLabel(g, e);
    },
    value(g, e, ctx) {
      svgEl("rect", { class: "hmi-value-box", width: e.w, height: e.h, rx: 4, fill: paint(e.bg), stroke: paint(e.border), "stroke-width": 1.5 }, g);
      const x = e.align === "middle" ? e.w / 2 : e.align === "end" ? e.w - 8 : 8;
      const t = addText(g, fitValueText(valuePlaceholder(e, ctx), e), { x: x, y: e.h / 2, size: e.size, color: e.color, anchor: e.align, bold: e.bold, font: "mono", baseline: "central" });
      t.classList.add("hmi-value-text");
    },
    table(g, e, ctx) {
      drawTable(g, e, ctx);
    },
    lamp(g, e) {
      svgEl("ellipse", { class: "hmi-lamp-shape", cx: e.w / 2, cy: e.h / 2, rx: e.w / 2, ry: e.h / 2, fill: paint(e.offColor), stroke: paint(e.stroke), "stroke-width": 2 }, g);
    },
    button(g, e) {
      g.classList.add("hmi-btn");
      svgEl("rect", { class: "hmi-btn-face", width: e.w, height: e.h, rx: Math.min(8, e.h / 4), fill: paint(e.color) }, g);
      addText(g, e.text, { x: e.w / 2, y: e.h / 2, size: e.size, color: e.textColor, bold: true, baseline: "central" });
    },
    icon(g, e, ctx) {
      const key = (e.iconStyle || "outline") + "/" + e.icon;
      const data = ctx.icons && ctx.icons[key];
      svgEl("rect", { width: e.w, height: e.h, fill: "transparent" }, g);  // hit area for clicks
      if (!data) {
        svgEl("rect", { width: e.w, height: e.h, fill: "none", stroke: "#8b98a8", "stroke-dasharray": "4 3" }, g);
        addText(g, "…", { x: e.w / 2, y: e.h / 2, size: Math.min(e.w, e.h) / 3, color: "#8b98a8", baseline: "central" });
        if (ctx.loadIcon) ctx.loadIcon(e.iconStyle || "outline", e.icon);
        addLabel(g, e);
        return;
      }
      const inner = svgEl("svg", { class: "hmi-icon", width: e.w, height: e.h, viewBox: data.viewBox, preserveAspectRatio: "xMidYMid meet", overflow: "visible" }, g);
      const color = paint(e.point ? e.offColor : e.color);
      const attrs = data.mode === "fill" ? { fill: color, stroke: "none" }
        : { fill: "none", stroke: color, "stroke-width": e.strokeWidth || 2, "stroke-linecap": "round", "stroke-linejoin": "round" };
      const paintGroup = svgEl("g", { class: "hmi-icon-paint", color: color, ...attrs }, inner);
      paintGroup.dataset.mode = data.mode;
      // Shapes come from the server's icon index (geometry attributes only), set with setAttribute.
      data.nodes.forEach((n) => { if (ICON_SHAPES.has(n[0])) svgEl(n[0], n[1], paintGroup); });
      addLabel(g, e);
    },
    bar(g, e) {
      svgEl("rect", { width: e.w, height: e.h, fill: paint(e.bg), stroke: paint(e.stroke), "stroke-width": 1.5, rx: 3 }, g);
      const horizontal = e.orientation === "horizontal";
      svgEl("rect", { class: "hmi-bar-level", x: 0, y: horizontal ? 0 : e.h, width: horizontal ? 0 : e.w, height: horizontal ? e.h : 0, fill: paint(e.color), rx: 3 }, g);
    },
  };

  /**
   * Build the SVG group for one element.
   * @param {Object} e Layout element.
   * @param {Object} ctx Render context.
   * @returns {SVGGElement}
   */
  function createNode(e, ctx) {
    const g = svgEl("g", { class: "hmi-el hmi-t-" + e.type, "data-id": e.id });
    if (e.type !== "line" && e.type !== "pipe") {
      let tf = "translate(" + e.x + " " + e.y + ")";
      if (e.rot) tf += " rotate(" + e.rot + " " + e.w / 2 + " " + e.h / 2 + ")";
      g.setAttribute("transform", tf);
    }
    if (e.opacity !== undefined && e.opacity < 1) g.setAttribute("opacity", e.opacity);
    if (e.vis === "hidden" || e.vis === "tag") g.classList.add("hmi-vis-off");  // tag rule: hidden until a value arrives
    if (e.vis === "hidden") g.classList.add("hmi-vis-fixed");
    if (e.link) { g.classList.add("hmi-link"); g.setAttribute("data-link", e.link); }
    const draw = DRAW[e.type];
    if (draw) draw(g, e, ctx);
    const p = e.point && ctx.points[e.point];
    const tip = [e.name, p ? p.label + " (" + p.plc + " " + p.address + ")" : ""].filter(Boolean).join(" – ");
    if (tip) svgEl("title", {}, g).textContent = tip;
    return g;
  }

  /**
   * Render a whole layout into an <svg> (clears it first).
   * @param {SVGSVGElement} svg Target element.
   * @param {Object} layout Layout document.
   * @param {Object} ctx Render context.
   * @returns {{nodes: Object<string, SVGGElement>, layer: SVGGElement, background: SVGGElement}}
   */
  function renderLayout(svg, layout, ctx) {
    const c = layout.canvas;
    svg.replaceChildren();
    svg.setAttribute("viewBox", "0 0 " + c.width + " " + c.height);
    const background = svgEl("g", { class: "hmi-background" }, svg);
    svgEl("rect", { width: c.width, height: c.height, fill: paint(c.background) }, background);
    if (c.backgroundImage) {
      const par = { contain: "xMidYMid meet", stretch: "none", cover: "xMidYMid slice" }[c.backgroundFit] || "xMidYMid meet";
      svgEl("image", { href: urlFor(ctx.urls.asset, c.backgroundImage), width: c.width, height: c.height, preserveAspectRatio: par }, background);
    }
    const layer = svgEl("g", { class: "hmi-layer" }, svg);
    const nodes = {};
    layout.elements.forEach((e) => {
      nodes[e.id] = createNode(e, ctx);
      layer.appendChild(nodes[e.id]);
    });
    return { nodes: nodes, layer: layer, background: background };
  }

  /**
   * Interpret a live value as ON/OFF.
   * @param {*} value Engineering value.
   * @returns {boolean}
   */
  function isOn(value) {
    if (typeof value === "boolean") return value;
    if (typeof value === "number") return value !== 0;
    return !!value;
  }

  /**
   * Fraction (0..1) of value between min and max.
   * @returns {number}
   */
  function fraction(value, min, max) {
    if (typeof value !== "number" || !(max > min)) return 0;
    return Math.min(1, Math.max(0, (value - min) / (max - min)));
  }

  /**
   * Apply live values to rendered nodes.
   * @param {Object<string, SVGGElement>} nodes Map id -> group from renderLayout.
   * @param {Object} layout Layout document.
   * @param {Object<string, {value:*, display:string, quality:string, error:?string}>} values From /api/.../values.
   * @param {Object} ctx Render context.
   */
  function applyValues(nodes, layout, values, ctx) {
    layout.elements.forEach((e) => {
      if (e.vis === "tag" && nodes[e.id]) {
        nodes[e.id].classList.toggle("hmi-vis-off", !isVisible(e, values[String(e.visPoint)]));
      }
      if (e.type === "table") { if (nodes[e.id] && Array.isArray(e.cellTags)) applyTableValues(nodes[e.id], e, values, ctx); return; }
      if (!e.point) return;
      const g = nodes[e.id];
      const v = values[String(e.point)];
      if (!g || !v) return;
      const bad = v.quality !== "good";
      g.classList.toggle("hmi-bad", bad);
      g.classList.toggle("hmi-stale", Boolean(v.stale));
      const p = ctx.points[e.point];
      const title = g.querySelector(":scope > title");
      if (title) title.textContent = (e.name ? e.name + " – " : "") + (p ? p.label + ": " : "") + (bad ? "ERROR " + (v.error || "") : v.display)
        + (v.stale ? " (last value – PLC reconnecting)" : "");
      const on = !bad && isOn(v.value);
      g.dataset.value = JSON.stringify(v.value);

      switch (e.type) {
        case "rect":
        case "ellipse":
          g.querySelector(".hmi-shape").setAttribute("fill", paint(on ? e.onColor : e.offColor));
          break;
        case "line":
          g.querySelector(".hmi-shape").setAttribute("stroke", paint(on ? e.onColor : e.offColor));
          break;
        case "pipe":
          g.classList.toggle("hmi-on", on);
          break;
        case "symbol": {
          const def = (window.HMI_SYMBOLS || {})[e.symbol] || {};
          if (def.mode === "level") {
            const f = bad ? 0 : fraction(v.value, e.min, e.max);
            g.querySelectorAll(".sv").forEach((lv) => {
              const top = parseFloat(lv.dataset.top), bottom = parseFloat(lv.dataset.bottom);
              const h = (bottom - top) * f;
              lv.setAttribute("y", bottom - h);
              lv.setAttribute("height", h);
            });
          } else {
            g.classList.toggle("hmi-on", on);
            g.style.setProperty("--sym-accent", on ? e.onColor : e.offColor);
          }
          break;
        }
        case "value": {
          const t = g.querySelector(".hmi-value-text");
          t.textContent = fitValueText((e.prefix || "") + (bad ? "ERR" : v.display), e);
          const rule = bad ? null : matchColorRule(e, v);
          t.setAttribute("fill", paint(rule && rule.color ? rule.color : e.color));
          const boxBg = g.querySelector(".hmi-value-box");
          if (boxBg) boxBg.setAttribute("fill", paint(rule && rule.bg && rule.bg !== "none" ? rule.bg : e.bg));
          g.classList.toggle("hmi-alarm", !!(rule && rule.frame));
          if (rule && rule.frame) g.style.setProperty("--hmi-frame", paint(rule.color || "#e74c3c"));
          g.classList.toggle("hmi-blink-el", !!(rule && rule.blink));
          break;
        }
        case "lamp":
          g.querySelector(".hmi-lamp-shape").setAttribute("fill", paint(on ? e.onColor : e.offColor));
          g.classList.toggle("hmi-blink", on && !!e.blink);
          break;
        case "button":
          g.classList.toggle("hmi-on", on);
          break;
        case "icon": {
          const pg = g.querySelector(".hmi-icon-paint");
          if (pg) {
            const c = paint(on ? e.onColor : e.offColor);
            pg.setAttribute("color", c);
            pg.setAttribute(pg.dataset.mode === "fill" ? "fill" : "stroke", c);
          }
          g.classList.toggle("hmi-blink-el", on && !!e.blink);
          break;
        }
        case "bar": {
          const lvl = g.querySelector(".hmi-bar-level");
          const f = bad ? 0 : fraction(v.value, e.min, e.max);
          if (e.orientation === "horizontal") lvl.setAttribute("width", e.w * f);
          else { lvl.setAttribute("y", e.h * (1 - f)); lvl.setAttribute("height", e.h * f); }
          break;
        }
        default:
          break;
      }
    });
  }

  /**
   * Show live values in the table cells that are bound to tags (text, colour rules, tooltip).
   * @param {SVGGElement} g Table group.
   * @param {Object} e Table element.
   * @param {Object} values Live values by tag id.
   * @param {Object} ctx Render context.
   */
  function applyTableValues(g, e, values, ctx) {
    const sz = tableSizes(e);
    for (let r = 0; r < e.rows; r++) {
      for (let c = 0; c < e.cols; c++) {
        const tag = cellTag(e, r, c);
        const v = tag && values[String(tag.point)];
        if (!v) continue;
        const sel = '[data-row="' + r + '"][data-col="' + c + '"]';
        const t = g.querySelector(".hmi-table-live" + sel);
        if (!t) continue;
        const f = cellFormat(e, r, c);
        const bad = v.quality !== "good";
        const raw = cellText(e, r, c, ctx, v);
        t.textContent = fitCellText(raw, sz.cols[c], f.size);
        const p = ctx && ctx.points ? ctx.points[tag.point] : null;
        svgEl("title", {}, t).textContent = (p ? p.label + ": " : "") + (bad ? "ERROR " + (v.error || "") : raw)
          + (v.stale ? " (last value – PLC reconnecting)" : "");
        const rule = bad ? null : (tag.colorRules || []).find((x) => ruleMatches(x, v)) || null;
        t.setAttribute("fill", paint(bad ? "#8b98a8" : rule && rule.color ? rule.color : f.color));
        t.classList.toggle("hmi-blink-el", !!(rule && rule.blink));
        const bg = g.querySelector(".hmi-table-cell-bg" + sel);
        if (bg) bg.setAttribute("fill", paint(rule && rule.bg && rule.bg !== "none" ? rule.bg : f.bg));
        let frame = g.querySelector(".hmi-table-live-frame" + sel);
        if (rule && rule.frame) {
          if (!frame) {
            frame = svgEl("rect", { class: "hmi-table-live-frame", x: sz.x[c] + 1, y: sz.y[r] + 1, width: Math.max(1, sz.cols[c] - 2),
              height: Math.max(1, sz.rows[r] - 2), fill: "none", "stroke-width": 2 }, g);
            frame.dataset.row = r;
            frame.dataset.col = c;
          }
          frame.setAttribute("stroke", paint(rule.color || "#e74c3c"));
        } else if (frame) {
          frame.remove();
        }
      }
    }
  }

  /**
   * Evaluate an element's visibility rule against a tag value.
   * Unknown or bad values hide the element.
   * @param {Object} e Element with visOp / visValue.
   * @param {?Object} v Value object {value, quality} of the visPoint tag.
   * @returns {boolean} True when the element should be shown.
   */
  function isVisible(e, v) {
    if (!v || v.quality !== "good" || v.value === null || v.value === undefined) return false;
    const op = e.visOp || "on";
    if (op === "on") return isOn(v.value);
    if (op === "off") return !isOn(v.value);
    const raw = String(e.visValue === undefined || e.visValue === null ? "" : e.visValue).trim();
    let a = v.value, b = raw;
    if (typeof a === "boolean") b = ["1", "true", "on", "yes"].includes(raw.toLowerCase());
    else if (typeof a === "number") { b = parseFloat(raw); if (Number.isNaN(b)) return false; }
    else a = String(a);
    switch (op) {
      case "eq": return a === b;
      case "ne": return a !== b;
      case "gt": return a > b;
      case "ge": return a >= b;
      case "lt": return a < b;
      case "le": return a <= b;
      default: return true;
    }
  }

  window.HMIRender = { renderLayout, createNode, applyValues, urlFor, svgEl, isOn, isVisible, paint,
    colorRules, ruleMatches, matchColorRule, fitValueText, tableSizes, cellFormat, cellText };
})();
