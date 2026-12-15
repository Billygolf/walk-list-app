// Build walk lists from any voter spreadsheet (CSV, or tab-separated .txt), right in the browser.
// The file is read on this device only. Nothing is uploaded anywhere.
//
// Steps: read the file, match its columns to what a walk list needs, pick who gets a knock,
// then group voters into households (one per address + unit), order the streets, cut turfs,
// and add Google Maps legs. The result is the same list format the rest of the app uses.

// ---------- reading the file ----------

// Opens a file as text: unzips .gz, and falls back to Windows-1252 when it is not UTF-8
// (county voter exports often are).
export async function fileText(f) {
  let buf = await f.arrayBuffer();
  const head = new Uint8Array(buf, 0, Math.min(2, buf.byteLength));
  if (head[0] === 0x1f && head[1] === 0x8b) buf = await new Response(new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
  try { return new TextDecoder('utf-8', { fatal: true }).decode(buf); } catch { return new TextDecoder('windows-1252').decode(buf); }
}

function sniff(text) {
  const line = text.slice(0, text.indexOf('\n') + 1 || 2000);
  const n = (c) => line.split(c).length - 1;
  return [['\t', n('\t')], [',', n(',')], ['|', n('|')], [';', n(';')]].sort((a, b) => b[1] - a[1])[0][0];
}

// Splits delimited text into rows. Handles quoted cells with commas, quotes and line breaks.
export function parseTable(text, delim = sniff(text)) {
  text = text.replace(/^﻿/, '');
  const rows = []; let row = [], cell = '', q = false, i = 0;
  const L = text.length;
  while (i < L) {
    const c = text[i];
    if (q) {
      if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i += 2; continue; } q = false; i++; continue; }
      const j = text.indexOf('"', i); if (j < 0) { cell += text.slice(i); break; }
      cell += text.slice(i, j); i = j; continue;
    }
    if (c === '"' && cell === '') { q = true; i++; continue; }
    if (c === delim) { row.push(cell); cell = ''; i++; continue; }
    if (c === '\n' || c === '\r') {
      row.push(cell); if (row.length > 1 || row[0] !== '') rows.push(row);
      row = []; cell = ''; i += c === '\r' && text[i + 1] === '\n' ? 2 : 1; continue;
    }
    // copy a run of plain characters at once
    let j = i + 1;
    while (j < L) { const d = text[j]; if (d === delim || d === '\n' || d === '\r' || d === '"') break; j++; }
    cell += text.slice(i, j); i = j;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return { delim, head: (rows.shift() || []).map((h) => h.trim()), rows };
}

// ---------- columns ----------

// What a walk list needs. `guess` matches common header names (county voter files, VAN, Advantage, etc.).
export const FIELDS = [
  { k: 'group', label: 'Precinct (one list per value)', guess: /^(precinct( ?(id|code|number|no|split))?|pct|precinct_split|precinctsplit|precinct name)$/i },
  { k: 'house', label: 'House number', guess: /^(house[ _]?(num(ber)?|no)?|street[ _]?num(ber)?|st ?num|addr(ess)? ?num(ber)?|res(idence)?[ _]?house[ _]?num(ber)?)$/i },
  { k: 'street', label: 'Street', guess: /^(street([ _]?name)?|st(reet)? ?name|res(idence)?[ _]?street([ _]?name)?)$/i },
  { k: 'addr', label: 'Full address (if there is no house number column)', guess: /^((res(idence)?|street|mailing)?[ _]?address( ?(line)? ?1)?|addr(ess)?1?)$/i },
  { k: 'unit', label: 'Apartment or unit', guess: /^(unit|apt|apartment|unit[ _]?(num(ber)?|no)|apt[ _]?(num(ber)?|no)|address ?(line)? ?2|addr2)$/i },
  { k: 'city', label: 'City', guess: /^(res(idence)?[ _]?)?city$/i },
  { k: 'zip', label: 'ZIP code', guess: /^(res(idence)?[ _]?)?zip([ _]?code)?5?$|^postal[ _]?code$/i },
  { k: 'name', label: 'Voter name', guess: /^((full|voter)[ _]?name|name)$/i },
  { k: 'phone', label: 'Phone', guess: /^(phone([ _]?(num(ber)?|1))?|cell([ _]?phone)?|home[ _]?phone|landline|telephone)$/i },
  { k: 'label', label: 'Label on each door (party, score…)', guess: /^(party([ _]?(code|affiliation|reg(istration)?))?|registered party|party_code)$/i },
  { k: 'lat', label: 'Latitude', guess: /^(lat|latitude)$/i },
  { k: 'lon', label: 'Longitude', guess: /^(lon|lng|long|longitude)$/i },
  { k: 'cd', label: 'Congressional district', guess: /^(cd|cong(ressional)?([ _]?dist(rict)?)?|us ?house|congress)$/i },
  { k: 'sd', label: 'State Senate district', guess: /^(sd|state ?senate([ _]?dist(rict)?)?|senate([ _]?dist(rict)?)?|sen ?dist)$/i },
  { k: 'hd', label: 'State House district', guess: /^(hd|state ?(house|rep)([ _]?dist(rict)?)?|house([ _]?dist(rict)?)?|rep ?dist|ld)$/i },
];

// Columns made from several others, for files that split a street or a name into parts.
function derived(head) {
  const at = (re) => head.findIndex((h) => re.test(h));
  const out = [];
  const st = [at(/^(pre|prefix)[ _]?dir(ection)?$/i), at(/^street[ _]?name$/i), at(/^(street[ _]?type|st[ _]?type|suffix|street[ _]?suffix)$/i), at(/^(post|suffix)[ _]?dir(ection)?$/i)];
  if (st[1] >= 0 && st.filter((x) => x >= 0).length > 1) out.push({ id: 'd:street', label: `Street, from ${st.filter((x) => x >= 0).map((x) => head[x]).join(' + ')}`, parts: st.filter((x) => x >= 0), field: 'street' });
  const hn = [at(/^house[ _]?num(ber)?$/i), at(/^house[ _]?(suffix|fraction)$/i)];
  if (hn[0] >= 0 && hn[1] >= 0) out.push({ id: 'd:house', label: `House number, from ${head[hn[0]]} + ${head[hn[1]]}`, parts: hn, field: 'house' });
  const un = [at(/^unit[ _]?type$/i), at(/^unit[ _]?(num(ber)?|no)$/i)];
  if (un[0] >= 0 && un[1] >= 0) out.push({ id: 'd:unit', label: `Unit, from ${head[un[0]]} + ${head[un[1]]}`, parts: un, field: 'unit' });
  const pc = [at(/^precinct$/i), at(/^(split|precinct[ _]?split)$/i)];
  if (pc[0] >= 0 && pc[1] >= 0) out.push({ id: 'd:group', label: `Precinct, from ${head[pc[0]]}.${head[pc[1]]}`, parts: pc, field: 'group', sep: '.' });
  const nm = [at(/^first[ _]?name$/i), at(/^(middle[ _]?name|middle[ _]?initial|mi)$/i), at(/^last[ _]?name$/i), at(/^(name[ _]?suffix|suffix)$/i)];
  if (nm[0] >= 0 && nm[2] >= 0) out.push({ id: 'd:name', label: `Name, from ${head[nm[0]]} + ${head[nm[2]]}`, parts: [nm[0], nm[2], nm[3]].filter((x) => x >= 0), field: 'name' });
  return out;
}

export function guessMap(head) {
  const der = derived(head), map = {};
  for (const f of FIELDS) {
    const d = der.find((x) => x.field === f.k);
    if (d) { map[f.k] = d.id; continue; }
    const i = head.findIndex((h) => f.guess.test(h.replace(/[_.]+/g, ' ').trim()) || f.guess.test(h));
    if (i >= 0 && !Object.values(map).includes(String(i))) map[f.k] = String(i);
  }
  if (map.house && map.street) delete map.addr;
  return { map, der };
}

function getter(id, der) {
  if (id === undefined || id === '') return () => '';
  if (id.startsWith('d:')) { const d = der.find((x) => x.id === id); return (r) => d.parts.map((i) => (r[i] || '').trim()).filter(Boolean).join(d.sep || ' '); }
  const i = +id; return (r) => (r[i] || '').trim();
}

// The most common values in one column, for the "who gets a knock" checkboxes.
export function valueCounts(rows, id, der, max = 40) {
  const get = getter(id, der), c = new Map();
  for (const r of rows) { const v = get(r).toUpperCase() || '(blank)'; c.set(v, (c.get(v) || 0) + 1); }
  const all = [...c.entries()].sort((a, b) => b[1] - a[1]);
  return { list: all.slice(0, max), more: Math.max(0, all.length - max) };
}

// ---------- building ----------

const natkey = (s) => String(s || '').split(/(\d+)/).map((t, i) => (i % 2 ? t.padStart(10, '0') : t)).join('');
const DIR = /^(N|S|E|W|NE|NW|SE|SW|NORTH|SOUTH|EAST|WEST|NORTHEAST|NORTHWEST|SOUTHEAST|SOUTHWEST)\s+/i;
const UNIT_RE = /\s+((APT|APARTMENT|UNIT|STE|SUITE|SPC|SPACE|LOT|TRLR|BLDG|RM|#)\.?\s*#?\s*[\w-]+)$/i;
const tc = (s) => String(s ?? '').toLowerCase().replace(/(^|[^a-z0-9'])([a-z])/g, (_, a, c) => a + c.toUpperCase()).replace(/\b(Nw|Sw|Ne|Se|Ii|Iii|Iv)\b/g, (w) => w.toUpperCase());
const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim().toUpperCase();

// "123 Main St Apt 4" -> house "123", street "MAIN ST", unit "APT 4"
function splitAddr(a) {
  let s = clean(a).replace(/,.*$/, ''), unit = '';
  const u = UNIT_RE.exec(s); if (u) { unit = u[1].replace(/^#\s*/, '#'); s = s.slice(0, u.index); }
  const m = /^(\d+[A-Z]?(?:[ -]\d\/\d)?|\d+-\d+)\s+(.+)$/.exec(s);
  return m ? { house: m[1], street: m[2], unit } : { house: '', street: s, unit };
}

function cut(rows, target) {
  const cap = Math.max(target, Math.round(target * 1.4)), out = [];
  let cur = [];
  rows.forEach((r, i) => {
    cur.push(r); const nx = rows[i + 1];
    if (nx && (cur.length >= cap || (cur.length >= target && nx.street !== r.street))) { out.push(cur); cur = []; }
  });
  if (cur.length) out.push(cur);
  return out;
}

const median = (a) => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); return s[s.length >> 1]; };
const mode = (a) => { const c = new Map(); let best = null, bn = 0; for (const v of a) { if (!v) continue; const n = (c.get(v) || 0) + 1; c.set(v, n); if (n > bn) { bn = n; best = v; } } return best; };
const distNum = (v) => { const m = /(\d+)/.exec(v || ''); return m ? +m[1] : 0; };

// Orders streets by walking from each street to the nearest one not yet visited, starting in the northwest corner.
function nearestOrder(streets) {
  const left = [...streets], out = [];
  let cur = left.reduce((a, b) => (b.lat - b.lon * 0.7 > a.lat - a.lon * 0.7 ? b : a));   // most north-west
  while (cur) {
    out.push(cur); left.splice(left.indexOf(cur), 1);
    let best = null, bd = Infinity;
    const k = Math.cos((cur.lat * Math.PI) / 180);
    for (const s of left) { const d = (s.lat - cur.lat) ** 2 + ((s.lon - cur.lon) * k) ** 2; if (d < bd) { bd = d; best = s; } }
    cur = best;
  }
  return out;
}

/**
 * opts: { map, der, include: Set of label values (empty = everyone), exclude: Set, filterCol,
 *         turf, stops, travel: 'auto'|'walking'|'driving', order: 'street'|'near', prefix, state, single }
 * Returns { packs, stats }.
 */
export function buildPacks(rows, o) {
  const g = Object.fromEntries(FIELDS.map((f) => [f.k, getter(o.map[f.k], o.der)]));
  const fv = getter(o.filterCol, o.der);
  const useAddr = !o.map.house || !o.map.street;
  const stats = { voters: rows.length, noAddr: 0, households: 0, skipped: 0, doors: 0 };
  const groups = new Map();
  for (const r of rows) {
    let house, street, unit;
    if (useAddr) ({ house, street, unit } = splitAddr(g.addr(r)));
    else { house = clean(g.house(r)); street = clean(g.street(r)); unit = ''; }
    if (o.map.unit) unit = clean(g.unit(r)) || unit;
    if (!street) { stats.noAddr++; continue; }
    const grp = o.single || clean(g.group(r)) || '(no precinct)';
    let hhs = groups.get(grp); if (!hhs) groups.set(grp, (hhs = new Map()));
    const key = `${house}|${street}|${unit}`;
    let h = hhs.get(key);
    if (!h) hhs.set(key, (h = { house, street, unit, voters: [] }));
    h.voters.push(r);
  }
  const packs = [];
  const names = [...groups.keys()].sort((a, b) => natkey(a).localeCompare(natkey(b)));
  for (const grp of names) {
    const doors = [], cities = [], gaps = [];
    for (const h of groups.get(grp).values()) {
      stats.households++;
      const vals = h.voters.map((r) => fv(r).toUpperCase() || '(BLANK)');
      if (o.exclude.size && vals.some((v) => o.exclude.has(v === '(BLANK)' ? '(blank)' : v))) { stats.skipped++; continue; }
      if (o.include.size && !vals.some((v) => o.include.has(v === '(BLANK)' ? '(blank)' : v))) { stats.skipped++; continue; }
      const first = h.voters[0];
      const city = tc(g.city(first)), zip = g.zip(first).slice(0, 5);
      const labels = [...new Set(h.voters.map((r) => g.label(r).toUpperCase()).filter(Boolean))];
      const lat = parseFloat(g.lat(first)), lon = parseFloat(g.lon(first));
      cities.push(city || zip ? `${city}${city && o.state ? ', ' : ''}${o.state}${zip ? ' ' + zip : ''}`.trim() : '');
      doors.push({
        house: h.house, street: h.street, unit: h.unit, lat, lon,
        addr: [h.house, h.street, h.unit].filter(Boolean).join(' '),
        name: g.name(first) ? tc(g.name(first)) : '',
        hh: String(h.voters.length), tier: (labels.join('/').length > 4 ? labels.map((v) => v[0]).join('/') : labels.join('/')) || '-',   // fits the printed Tier column
        phone: h.voters.map((r) => g.phone(r)).find(Boolean) || '',
        q: `${[h.house, h.street].filter(Boolean).join(' ')}, ${city ? city + ', ' : ''}${o.state}${zip ? ' ' + zip : ''}`.replace(/, $/, ''),
        cd: distNum(g.cd(first)), sd: distNum(g.sd(first)), hd: distNum(g.hd(first)),
      });
    }
    if (!doors.length) continue;
    // order: streets (by name, or nearest street next when there are coordinates), then house number, then unit
    const byStreet = new Map();
    for (const d of doors) { let s = byStreet.get(d.street); if (!s) byStreet.set(d.street, (s = { street: d.street, doors: [] })); s.doors.push(d); }
    let streets = [...byStreet.values()];
    for (const s of streets) {
      s.doors.sort((a, b) => (parseInt(a.house, 10) || 0) - (parseInt(b.house, 10) || 0) || a.house.localeCompare(b.house) || natkey(a.unit).localeCompare(natkey(b.unit)));
      const ll = s.doors.filter((d) => Number.isFinite(d.lat) && Number.isFinite(d.lon) && d.lat);
      s.lat = ll.length ? ll.reduce((a, d) => a + d.lat, 0) / ll.length : NaN;
      s.lon = ll.length ? ll.reduce((a, d) => a + d.lon, 0) / ll.length : NaN;
      const nums = [...new Set(s.doors.map((d) => parseInt(d.house, 10)).filter((n) => n > 0))];
      for (let i = 1; i < nums.length; i++) gaps.push(nums[i] - nums[i - 1]);
    }
    const byName = (a, b) => a.street.replace(DIR, '').localeCompare(b.street.replace(DIR, '')) || a.street.localeCompare(b.street);
    streets.sort(byName);
    if (o.order === 'near') {
      const has = streets.filter((s) => Number.isFinite(s.lat)), none = streets.filter((s) => !Number.isFinite(s.lat));
      if (has.length) streets = [...nearestOrder(has), ...none];
    }
    const ordered = streets.flatMap((s) => s.doors);
    const travel = o.travel === 'auto' ? (median(gaps) >= 40 ? 'driving' : 'walking') : o.travel;
    const turfs = cut(ordered, o.turf).map((chunk, ti) => {
      const rws = chunk.map((d, i) => ({ n: i + 1, knock: true, addr: d.addr, name: d.name, hh: d.hh, tier: d.tier, phone: d.phone, street: d.street, map: Math.floor(i / o.stops) + 1 }));
      const maps = [];
      for (let m = 0; m < chunk.length; m += o.stops) {
        const seg = chunk.slice(m, m + o.stops), p = new URLSearchParams({ api: '1', destination: seg[seg.length - 1].q, travelmode: travel });
        if (m) p.set('origin', chunk[m - 1].q);
        if (seg.length > 1) p.set('waypoints', seg.slice(0, -1).map((d) => d.q).join('|'));
        const ss = [...new Set(seg.map((d) => d.street))];
        maps.push({ url: 'https://www.google.com/maps/dir/?' + p.toString().replace(/\+/g, '%20'), label: `Map ${m / o.stops + 1} · ${ss.length === 1 ? tc(ss[0]) : `${tc(ss[0])} → ${tc(ss[ss.length - 1])}`}` });
      }
      const ss = [...new Set(chunk.map((d) => d.street))];
      return { id: `T${ti + 1}`, name: ss.length === 1 ? ss[0] : `${ss[0]} → ${ss[ss.length - 1]} (${ss.length} streets)`, maps, rows: rws };
    });
    stats.doors += doors.length;
    const title = o.single || (/^(precinct|pct)\b/i.test(grp) ? tc(grp) : `${o.prefix}${grp}`.trim());
    const pack = { v: 1, title, mode: travel, area: mode(cities) || o.state, turfCount: turfs.length, turfs };
    const cd = mode(doors.map((d) => d.cd)), sd = mode(doors.map((d) => d.sd)), hd = mode(doors.map((d) => d.hd));
    if (cd && sd && hd) Object.assign(pack, { cd, sd, hd });
    packs.push(pack);
  }
  return { packs, stats };
}

// Compresses lists into one .json.gz file, the same kind HQ loads.
export async function gzipPacks(packs) {
  const blob = new Blob([JSON.stringify({ v: 1, packs })]);
  return new Response(blob.stream().pipeThrough(new CompressionStream('gzip'))).blob();
}
