'use strict';
/**
 * Phase 15 BE-E — the ONE registry of translatable server-error identities
 * (docs/PHASE_15_OPERATIONS.md §1).
 *
 * A converted error answers with BOTH:
 *   - `message`: the human English sentence it always sent (logs, curl, old clients), and
 *   - `key` + `params`: the identity a client renders in its own language.
 *
 * ```json
 * { "error": { "code": "CONFLICT", "message": "Backup email \"x@y\" is already used by assignment A-000012",
 *              "key": "backupEmailInUse", "params": { "email": "x@y", "assignmentCode": "A-000012" } } }
 * ```
 *
 * Rules for adding a key:
 *   - the key is camelCase and names the FAILURE, not the sentence ("backupEmailInUse", never "conflict1");
 *   - `params` carries the values the sentence interpolates — never a pre-built English fragment, so a
 *     translator can place them wherever the target language needs them;
 *   - the English text is written ONCE, here. A route calls `errorText(K.someKey, params)` for `message`
 *     and passes the same key in the AppError identity, so no sentence lives in two files.
 *
 * A message that is not in this registry has no `key` at all and falls back to its English `message`
 * (the client shows the message — the pre-Phase-15 behaviour). The rest of the ~200 strings stay
 * unconverted on purpose: the registry grows as messages are touched.
 */

/** `{name}` → params.name. A missing param is left verbatim so the bug is visible in the log. */
const PLACEHOLDER = /\{(\w+)\}/g;

/**
 * key → English default text. The text is byte-identical to the message the route sent before this
 * card, so existing tests, log readers and curl sessions keep working unchanged.
 */
const ERROR_MESSAGES = Object.freeze({
  /* ───────────── auth — session, credentials, permission ───────────── */
  authRequired: 'Authentication required',
  invalidCredentials: 'Invalid username or password',
  sessionExpired: 'Access token expired',
  invalidToken: 'Invalid access token',
  accountDisabled: 'Account disabled or not found',
  forbidden: 'You do not have permission to perform this action',
  noRefreshToken: 'Missing refresh token',
  invalidRefreshToken: 'Invalid refresh token',
  refreshTokenExpired: 'Refresh token expired',
  refreshReuse: 'Refresh token reuse detected; please log in again',
  refreshTokenUsed: 'Refresh token already used',

  /* ───────────── "X not found" — the one 404 per entity ───────────── */
  userNotFound: 'User not found',
  assetNotFound: 'Asset not found',
  roomNotFound: 'Room not found',
  assignmentNotFound: 'Assignment not found',
  accountNotFound: 'Account not found',
  categoryNotFound: 'Category not found',
  returnRecordNotFound: 'Return record not found',
  employeeNotFound: 'Employee not found',
  moveSameEmployee: 'Pick a different employee — the asset is already handed to this one',
  moveItemsOutstanding: 'This return still has {count} item(s) not returned. Hand everything back before moving the assignment.',

  /* ───────────── assets — duplicates and guards ───────────── */
  duplicateImei: 'This IMEI is already used by another phone — each phone needs its own IMEI',
  duplicateFieldTaken: 'This {fields} is already taken by another record',
  imeiAssignedToActive: 'IMEI {imei} is already assigned to an active assignment',
  phoneImeiRequired: 'phone.imei is required when adding phone details',
  categoryDeactivated: 'Category is deactivated',
  assetUnavailable: 'Asset "{assetCode}" ({name}) is not available for handover: {why}',
  assetCategoryMismatch: '{field} must be an asset of the "{category}" category ("{assetCode}" is in "{assetCategory}")',
  assetAssignedForChange: 'Asset is part of an active assignment; return it before changing status, category or disposing it',
  assetAssignedReturnFirst: 'Asset is part of an active assignment; return it first',
  /** Phase 25 BE-25A — GET /assets/export refuses a set larger than ASSET_EXPORT_MAX_ROWS instead of writing a
   *  truncated file (a file that silently loses assets is worse than no file). */
  assetExportTooManyRows:
    'This export would contain {count} assets; the limit is {max} rows. Narrow the filter (category, room, status, condition) and try again.',

  /* ───────────── categories ───────────── */
  categoryNameTaken: 'A category named "{name}" already exists at this level',
  categoryPrefixTaken: 'Code prefix "{prefix}" is already used by category "{category}"',
  categoryInUse: 'Category is in use ({assets} asset(s), {children} subcategorie(s)); deactivate it instead (PATCH isActive=false)',

  /* ───────────── rooms ───────────── */
  roomCodeTaken: 'A room with that code already exists',
  roomInUse: 'Room is still referenced by an employee, work identity, user, or asset and cannot be deleted',

  /* ───────────── assignments ───────────── */
  assignmentNotDraft: 'Assignment is not DRAFT (status: {status})',
  assignmentNotActive: 'Assignment is not ACTIVE (status: {status}) — only ACTIVE assignments can be returned',
  seatNameRequired: 'This employee is in the Call Center — a seat name is required ({employee})',
  workIdentityNameRequired: 'workIdentity.name is required',
  assetNotItemOfAssignment: 'assetId must be an item of this assignment',
  /** A request field names a record that does not exist (e.g. `employeeId`), keeping the API's own wording. */
  fieldDoesNotExist: '{field} does not exist',

  /* ───────────── accounts — a login another handover holds ───────────── */
  accountInUse: 'Account is in use by an active assignment',
  assetLinkedToAccount: 'That asset is already linked to another account',
  accountInUseByAssignment: 'Account "{identifier}" is already in use by assignment {assignmentCode}',
  decryptFailed: 'Stored credential could not be decrypted (wrong CREDENTIALS_ENC_KEY?)',
  backupEmailInUse: 'Backup email "{email}" is already used by assignment {assignmentCode}',
  backupEmailIsWhatsappAccount:
    'Backup email "{email}" is the identifier of a WhatsApp account already in use by assignment {assignmentCode}',
  /** Phase 27 BE-27 — the WhatsApp backup Gmail is chosen from the accounts list, so a wrong pick is named. */
  backupAccountNotEmail: 'Account "{identifier}" is a {kind} account — a WhatsApp backup must be a GMAIL account',
  backupAccountInactive: 'Account "{identifier}" is inactive — activate it before using it as a WhatsApp backup',
  backupAccountNotBackup: 'Account "{identifier}" is not marked as a WhatsApp backup account',
  whatsappAccountInUse: 'WhatsApp account "{identifier}" is already in use by active assignment {assignmentCode}',
  phoneNumberInUse: 'Phone number "{number}" is already in use ({slot}) by active assignment {assignmentCode}',

  /* ───────────── returns — what may be handed back and how it is settled ───────────── */
  resolutionInvalid: 'resolution must be one of: {options}',
  resolveTargetExclusive: 'Give exactly one of assetId or accountId',
  conditionInvalid: 'condition must be one of: {options}',
  assetNotInAssignment: 'assetId is not an item of this assignment',
  accountNotInAssignment: 'accountId is not an account of this assignment',
  itemConditionNotInAssignment: 'itemConditions: asset {assetId} is not part of this assignment',
  unreturnedItemNotOpen: '"{label}" is not an open unreturned item of assignment {assignmentCode}',
  unreturnedItemResolved: '"{label}" of assignment {assignmentCode} was already resolved ({resolution})',
  unreturnedItemChanged: '"{label}" changed while it was being resolved — reload and try again',

  /* ───────────── scanner ───────────── */
  scanNothingMatches:
    'Nothing matches "{query}". Try the asset code (e.g. PHN-000005) or the assignment code (e.g. A-000001).',

  /* ───────────── label settings validation ───────────── */
  labelCustomFieldUnknown: 'Unknown custom field: "{field}". Define the column on the Categories page first.',
  labelCustomFieldsUnknown: 'Unknown custom fields: {fields}. Define the column on the Categories page first.',

  /* ───────────── uploads — multipart field names ───────────── */
  noImagesUploaded: 'No images uploaded (multipart field name: "photos")',
  backupNoFile: 'No backup uploaded (multipart field name: "file")',
  importNoWorkbook: 'No workbook uploaded (multipart field name: "file")',

  /* ───────────── backup — reading the file ───────────── */
  backupNotHandovers: 'This is not a handovers backup file',
  backupHeaderWrong: 'This is not a handovers backup file (wrong file header)',
  backupWrongPassphrase: 'Wrong passphrase — the file could not be decrypted',
  backupNotZip: 'The backup payload is not a ZIP archive',
  backupZipDirectoryCorrupt: 'The backup ZIP directory is corrupt',
  backupZipEntryCorrupt: 'The backup ZIP entry {name} is corrupt',
  backupZipEntryCompression: 'The backup ZIP entry {name} uses an unsupported compression method',
  backupZipEntryChecksum: 'The backup ZIP entry {name} failed its checksum',
  backupMissingManifest: 'The backup has no manifest.json / data.json',
  backupManifestInvalidJson: 'The backup manifest or data is not valid JSON',
  backupUnsupportedFormat: 'This backup is format {format}; this server restores format 1',
  backupWrongApp: 'This file is not a handovers-sys backup',
  backupDataNotObject: 'The backup data.json is not an object',
  backupEntityNotList: 'The backup data.json field "{entity}" is not a list',
  backupScopeRecordMissing: 'The scope names a record that does not exist',
  backupScopeRecordMissingDetail: 'No record with id {id}',

  /* ───────────── backup — the per-record decisions of a restore ───────────── */
  decisionsNotJson: 'The decisions field is not valid JSON',
  decisionsNotObject: 'decisions must be an object: { "<entity>": { "<id>": "skip|update|new" } }',
  decisionsMismatch: 'The decisions do not match this backup',
  decisionsUnknownEntity: 'Unknown entity type "{entity}" (allowed: {allowed})',
  decisionsMustBeObject: 'Must be an object mapping record id → skip | update | new',
  decisionsUnknownVerb: 'Unknown decision "{verb}" (allowed: {allowed})',
  decisionsNoRecord: 'No record with this id in the backup',

  /* ───────────── Excel import — the workbook itself ───────────── */
  importNotXlsx: 'The uploaded file is not an .xlsx workbook (Excel 2007+ format)',
  importUploadExpected: 'Upload an .xlsx workbook (Excel 2007+) in the "file" field',
  importUnreadable: 'The uploaded file could not be read as an .xlsx workbook',
  importNoWorksheet: 'The workbook has no worksheet',
  importDuplicateColumn: 'Column "{column}" appears more than once in the header row',
  importDuplicateColumnDetail: 'Duplicate column: {column}',
  importMissingColumns: 'Missing required column(s): {columns}',
  importCategoryRequired: 'categoryId is required for an assets import — download the template with a category selected',
  importCategoryRequiredDetail: 'categoryId is required for an assets import',

  /* ───────────── Excel import — one row's own error (a preview/apply body) ───────────── */
  importNameRequired: 'Name is required',
  importNameTooLong: 'Name must be at most 200 characters',
  importSerialTooLong: 'Serial number must be at most 100 characters',
  importCodeTooLong: 'Code must be at most 50 characters',
  importCodeCharset: 'Code may only contain letters, digits, dot, dash and underscore',
  importCodeDuplicateInFile: 'Code "{code}" appears twice in this file (row {row})',
  importCodeExists: 'Code "{code}" already exists in the system',
  importImeiDigits: 'IMEI must be 14-17 digits',
  importImeiDuplicateInFile: 'IMEI {imei} appears twice in this file (row {row})',
  importImeiExists: 'This IMEI already belongs to asset {assetCode}',
  importConditionInvalid: 'Condition must be one of: {options}',
  importQuantityInvalid: 'Quantity must be a whole number between 0 and 100000',
  importRoomUnknown: 'Unknown room code "{code}"',
  importNotesTooLong: 'Notes must be at most 5000 characters',
  importFieldRequired: '{field} is required',
  importFullNameRequired: 'Full name is required',
  importFullNameTooLong: 'Full name must be at most 150 characters',
  importDepartmentRequired: 'Department is required',
  importDepartmentUnknown: 'Unknown department "{name}"',
  importPhoneTooLong: 'Phone must be at most 50 characters',
  importEmailInvalid: 'Internal email is not a valid e-mail address',
  importStatusInvalid: 'Status must be one of: {options} (INACTIVE is accepted as LEFT)',
  importEmployeeDuplicateInFile: 'This employee ({name}) already appears on row {row}',
  importEmployeeExists: 'An employee with this name already exists in {department}',

  /* ───────────── Excel import — accounts (Phase 27, BE-27 import) ───────────── */
  // The `accounts` sheet: Kind + Identifier is the DB's unique key, the password is required on create only and is
  // never echoed back — the preview reports field names, never a value.
  importAccountKindRequired: 'Kind is required',
  importAccountKindInvalid: 'Kind must be one of: {options}',
  importAccountIdentifierRequired: 'Identifier is required',
  importAccountIdentifierTooLong: 'Identifier must be at most 200 characters',
  importAccountIdentifierEmail: 'A GMAIL account needs an e-mail address as its identifier',
  importAccountEmailInvalid: 'Email is not a valid e-mail address',
  importAccountPasswordRequired: 'A new account needs its password',
  importAccountPasswordTooLong: 'Password must be at most 500 characters',
  importAccountSubcategoryTooLong: 'Subcategory must be at most 100 characters',
  importYesNoInvalid: 'Must be yes or no',
  importBackupNotGmail: 'WhatsApp backup is only for a GMAIL account',
  importAccountDuplicateInFile: 'This account ({identifier}) already appears on row {row}',
  importAccountUnchanged: 'nothing to change — the account already matches this row',

  /* ───────────── Excel import — a row that cannot be matched (Phase 24 §4) ───────────── */
  // Warnings, not errors: the row is still imported (the asset must not be lost), but the preview says what a
  // second import of the same sheet will do. They travel on the row's `warnings` channel, keyed like the errors.
  importRowNoKey: 'no serial or IMEI — this row cannot be matched, so importing it again creates a duplicate',
  importNameAmbiguous: 'several assets share this name — add a serial number or IMEI to say which one',
  // A phone sheet's Color / Model / Make / Storage cell with no IMEI on the row: the asset is still imported (refusing
  // it would lose the phone), the phone record simply cannot exist without its unique IMEI (Phase 24 §3, BE-24C).
  importPhoneFieldsUnstored:
    'the phone details (color / model / make / storage) were not stored — a phone record needs an IMEI, and this row has none.',
});

/**
 * `ERROR_KEYS.backupEmailInUse === 'backupEmailInUse'` — routes import this and never write a key string
 * as a literal, so a renamed key breaks the build in one place, not silently in ten.
 */
const ERROR_KEYS = Object.freeze(Object.fromEntries(Object.keys(ERROR_MESSAGES).map((key) => [key, key])));

/** The English default for `key`, with `{name}` placeholders filled from `params`. */
function errorText(key, params) {
  const template = ERROR_MESSAGES[key];
  if (template === undefined) throw new Error(`Unknown error key: ${key}`);
  if (!params) return template;
  return template.replace(PLACEHOLDER, (whole, name) =>
    Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : whole,
  );
}

module.exports = { ERROR_MESSAGES, ERROR_KEYS, errorText, PLACEHOLDER };
