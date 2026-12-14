'use strict';
/**
 * Phase 25 — card BE-25A: the asset list as a file (GET /api/v1/assets/export?format=csv|xlsx).
 *
 * The route owns the FILTER (it reuses the list's own where-builder, so a file always holds exactly the rows the
 * screen shows); this module owns the shape of a row and the two serializers. Column order is what the owner's
 * reviewer reads the file by — it is the whole point of the export (assignment proposals are built against HIS
 * codes), so it is fixed here and tested:
 *
 *   Code, Category, Name, Serial number, IMEI, Condition, Status, Room, Holder, Quantity, Notes, Created
 */
const ExcelJS = require('exceljs');
const { guardCell } = require('./report.service');

/**
 * A filtered export is a working file, not a data migration: past this many rows the answer is a 400 that names
 * the limit and tells the caller to narrow the filter, rather than a workbook nobody can open.
 */
const ASSET_EXPORT_MAX_ROWS = 5000;

const ASSET_EXPORT_COLUMNS = [
  { key: 'code', header: 'Code' },
  { key: 'category', header: 'Category' },
  { key: 'name', header: 'Name' },
  { key: 'serialNumber', header: 'Serial number' },
  { key: 'imei', header: 'IMEI' },
  { key: 'condition', header: 'Condition' },
  { key: 'status', header: 'Status' },
  { key: 'room', header: 'Room' },
  { key: 'holder', header: 'Holder' },
  { key: 'quantity', header: 'Quantity' },
  { key: 'notes', header: 'Notes' },
  { key: 'createdAt', header: 'Created' },
];

/**
 * What the export reads: names, not ids. `listInclude` also carries `customValues` and the gallery photo count —
 * neither belongs in a file, and at 5000 rows they are pure weight.
 */
const ASSET_EXPORT_INCLUDE = {
  category: { select: { name: true } },
  phoneDetail: { select: { imei: true } },
  room: { select: { code: true } },
  currentHolder: { select: { fullName: true } },
};

/** One asset → one export row. `createdAt` stays a Date so XLSX writes a real date cell; CSV serialises it as ISO. */
function exportRow(asset) {
  return {
    code: asset.code,
    category: asset.category?.name ?? null,
    name: asset.name,
    serialNumber: asset.serialNumber ?? null,
    imei: asset.phoneDetail?.imei ?? null,
    condition: asset.condition,
    status: asset.status,
    room: asset.room?.code ?? null,
    holder: asset.currentHolder?.fullName ?? null,
    quantity: asset.qty,
    notes: asset.notes ?? null,
    createdAt: asset.createdAt,
  };
}

/**
 * LRI … PDI (U+2066 / U+2069): a neutral unicode-bidi isolate around the code, so Arabic Excel lays the cell out
 * LTR and keeps showing `PHN-000122` as a code instead of reordering it as RTL text. The characters are invisible
 * in every reader and Excel ignores them when the cell is copied as a value.
 */
const ltrIsolate = (s) => `\u2066${s}\u2069`;

/**
 * Every field is quoted, per the contract, and a user-supplied value that starts with a formula character keeps
 * report.service's guard (`'=…`) — quoting alone does NOT stop Excel from running `=HYPERLINK(...)` from a CSV.
 */
const csvField = (v) => `"${guardCell(v).replace(/"/g, '""')}"`;

/** UTF-8 with BOM (Excel on Windows reads Turkish characters correctly only with it), comma separated,
 *  CRLF per RFC 4180. The header row is quoted like every value. */
function assetsToCsv(rows) {
  const header = ASSET_EXPORT_COLUMNS.map((c) => csvField(c.header)).join(',');
  const body = rows.map((r) =>
    ASSET_EXPORT_COLUMNS.map((c) => csvField(c.key === 'code' && r.code != null ? ltrIsolate(r.code) : r[c.key])).join(','),
  );
  return '\uFEFF' + [header, ...body].join('\r\n') + '\r\n';
}

/** One sheet named `Assets`, its header row styled exactly like the import template's Data sheet (bold dark blue
 *  on light blue, thin bottom border, frozen) so a file exported from the app can be read back by an import. */
async function assetsToXlsx(rows) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Assets');

  const header = ws.getRow(1);
  ASSET_EXPORT_COLUMNS.forEach((col, i) => {
    const cell = header.getCell(i + 1);
    cell.value = col.header;
    cell.font = { bold: true, color: { argb: 'FF1F3864' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFDDEBF7' } };
    cell.alignment = { vertical: 'middle', wrapText: true };
    cell.border = { bottom: { style: 'thin', color: { argb: 'FF8EA9C1' } } };
    ws.getColumn(i + 1).width = Math.min(42, Math.max(14, col.header.length + 4));
  });
  header.height = 22;
  ws.views = [{ state: 'frozen', ySplit: 1 }];

  for (const r of rows) ws.addRow(ASSET_EXPORT_COLUMNS.map((c) => r[c.key]));
  return Buffer.from(await wb.xlsx.writeBuffer());
}

module.exports = {
  ASSET_EXPORT_MAX_ROWS,
  ASSET_EXPORT_COLUMNS,
  ASSET_EXPORT_INCLUDE,
  exportRow,
  assetsToCsv,
  assetsToXlsx,
};
