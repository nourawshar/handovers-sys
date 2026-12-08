# Phase 14 — Backup / restore file, and Excel import

Repo `/opt/data/handovers-sys`. Dev API `:4000`, web `:5173`, DB `handovers_dev` — do NOT restart them.
Backend tests: own DB + own port (docs/PHASE_10_BUGS.md). Never commit. Logins `admin / Admin#12345`.
All endpoints in this phase are **ADMIN only** (they move whole records and credentials). Every run writes an audit row.

## Owner decisions (fixed)
- The backup is **one file** the owner downloads and keeps. It is **encrypted with a passphrase he types** (the file contains account passwords), and it **includes photos**.
- Restoring **never** acts blind: a preview lists every record as *create / update / skip / conflict*, and the owner picks per record (with bulk "all skip" / "all update" buttons).
- Excel import covers **assets and employees** in this phase.

## A. Backup file format (`.hvsbackup`)
Binary, produced server-side:
```
magic  "HVB1" (4 bytes) | salt (16) | iv (12) | AES-256-GCM ciphertext (tag appended)
key = scrypt(passphrase, salt, 32)
```
The plaintext is a **ZIP**:
- `manifest.json` — `{ format:1, app:'handovers-sys', exportedAt, scope, includesPhotos, includesPasswords, counts:{...} }`
- `data.json` — the entities below
- `photos/<photoId>.<ext>` — the raw files when photos are included

`data.json` (ids preserved, ISO dates, no secrets beyond the encrypted account password):
`departments[{id,name,type,sortOrder,parentId}]`, `rooms[{id,code,type,managerEmployeeId}]`,
`categories[{id,name,parentId,codePrefix,sortOrder}]`, `categoryFields[{id,categoryId,key,label,type,options,sortOrder,required}]`,
`employees[{id,fullName,departmentTeamId,roomId,phoneContact,internalEmail,status,notes}]`,
`accounts[{id,kind,identifier,subcategory,email,passwordEnc|null,isActive,isWhatsAppBackup,notes}]`,
`workIdentities[{id,name,departmentTeamId,roomId}]`,
`assets[{id,code,categoryId,name,serialNumber,qty,condition,status,roomId,notes,currentHolderEmployeeId}]`,
`customValues[{id,assetId,fieldId,value}]`,
`phoneDetails[{id,assetId,imei,make,model,color,storageGb,sim1AssetId,sim2AssetId,bitrixAccountId,chargerCableAssetId,chargerAdapterAssetId, wa1PhoneNumber,wa1ChatNormalCount,wa1ChatArchivedCount,wa1BackupDate,wa1BackupUsedGB,wa1BackupTotalGB,wa1BackupEmail, wa2*…}]`
`assignments[{id,assignmentCode,type,status,employeeId,workIdentityId,assetId,assignedAt,expectedReturnAt,returnedAt,notes}]`,
`assignmentItems[{id,assignmentId,assetId,role,conditionAtHandover,returnCondition,returnedAt,isActive}]`,
`returnRecords[{id,assignmentId,returnedAt,returnedById,returnCondition,returnNotes,hasDiscrepancies}]`, `comparisonFields[{id,returnRecordId,fieldKey,label,valueAtHandover,valueAtReturn,isDiscrepancy,severity}]`,
`timelineEntries[{id,assignmentId,assetId,eventType,createdAt,createdById,snapshot}]`, `photos[{id,assetId,assignmentId,accountId,type,context,fileName,path,mimeType,sizeBytes,createdAt}]`.
**Never** export `User` rows (passwords/roles are seeded and belong to the deployment).
`passwordEnc` is the stored ciphertext, exported only when `includePasswords` is on; the same `CREDENTIALS_ENC_KEY` must be in place at restore, otherwise those accounts restore with an empty password and a warning.

**Export endpoint** — `POST /backup/export` (JSON body): `{ passphrase (min 8), includePhotos: bool, includePasswords: bool, scope: { all: true } | { roomIds:[], departmentIds:[] } | { assignmentIds:[] } }` → streams the file with `Content-Disposition: attachment; filename="handovers-<YYYY-MM-DD>.hvsbackup"`. Scope filters what is included: an assignment drags in its employee, assets and accounts it uses; the assets drag their category fields; departments/rooms referenced are always included so the file is self-contained.

## B. Restore
Preview — `POST /backup/preview` (multipart: file) with a form field `passphrase` → decrypt, validate the manifest, and answer per entity type a list of records with a proposed action:
`create` (nothing with this id/code exists), `update` (same id or same natural key exists — asset code, employee fullName+room, room code, category name, assignment code, account identifier), `conflict` (same natural key but a different id, or the record belongs to another record that will not exist). Include a human label per row (`PHN-000005 · Samsung Galaxy A12`).
Apply — `POST /backup/apply` (multipart + `passphrase` + `decisions` JSON: `{"assets":{ "<id>":"skip"|"update"|"new" }, ...}`) → inserts/updates in dependency order inside one transaction per entity group, rewrites photo files from the ZIP into `UPLOAD_DIR` (keeping the filename), and answers `{ created, updated, skipped, errors:[] }`. `new` on a matching natural key creates a fresh code/id (a second copy) — used when the owner wants both.
Safety: never delete anything; a record not in the file is untouched.

## C. Excel import (assets + employees)
Library: `exceljs` (already a dependency). Templates are generated on demand:
- `GET /import/template?type=assets&categoryId=<uuid>&lang=en|tr|ar` → an .xlsx with a header row, one example row, a `readme` sheet (what each column means, which are required) and a `lists` sheet (allowed values for condition/status).
  Columns: `Name*`, `Serial number`, `IMEI` (phones only), `Condition` (NEW|GOOD|FAIR|POOR|DAMAGED|DISPOSED), `Quantity`, `Room` (code), `Notes`, then **one column per custom field of that category** using the field's label.
- `GET /import/template?type=employees&lang=…` → `Full name*`, `Department*`, `Room`, `Phone`, `Internal email`, `Status` (ACTIVE|INACTIVE), `Notes`.
Rows are matched by header text, order does not matter; unknown headers are reported, not ignored.
- `POST /import/preview` (multipart xlsx + `type` + optional `categoryId`) → per row `{ row, action:'create'|'error', values:{...}, errors:[{column,message}] }` plus a summary. Validation: required fields, enum values, unknown room code, duplicate asset code inside the file, duplicate name+room for employees, IMEI already present in the DB.
- `POST /import/apply` (same upload + `skipErrors:true`) → creates the valid rows only, in one transaction per sheet, audit row, answers `{ created, skipped, errors }`.
Never update an existing asset/employee from a sheet in this phase — only create (updates go through the UI). Say so in the readme sheet.

## Cards
| Card | Owner | Files |
|---|---|---|
| **BE-B1** export | backend | `server/src/services/backup.service.js` (new), `server/src/routes/backup.routes.js` (new), `server/src/app.js`, `server/tests/phase14.export.test.js` |
| **BE-B2** restore | backend | `server/src/routes/backup.routes.js` (add the two routes), `server/src/services/backupRestore.service.js` (new), `server/tests/phase14.restore.test.js` (gated on BE-B1) |
| **BE-X** excel | backend | `server/src/services/import.service.js` (new), `server/src/routes/import.routes.js` (new), `server/src/app.js` (mount `/import`), `server/tests/phase14.import.test.js` |
| **FE-B** backup UI | frontend | `web/src/pages/settings/BackupPage.tsx` (new), `web/src/App.tsx` (route), `web/src/components/layout/AppLayout.tsx` (settings nav), `web/src/api/hooks.ts`+`types.ts` (add-only), `web/src/locales/*/backup.json` |
| **FE-X** import UI | frontend | `web/src/pages/import/ImportPage.tsx` (new), `web/src/App.tsx` (route), `web/src/components/layout/AppLayout.tsx` (nav), `web/src/api/hooks.ts`+`types.ts` (add-only), `web/src/locales/*/import.json` |
DoD: build/tests green; the export → wipe a scratch DB → restore round trip must reproduce the same counts and the same asset codes (BE-B); an Excel template filled by hand must import (BE-X); every UI string in en/tr/ar.
