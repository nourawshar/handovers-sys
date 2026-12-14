'use strict';
/**
 * Phase 14 — card BE-X: Excel templates + import for assets and employees (docs/PHASE_14_BACKUP_IMPORT.md §C).
 *
 * The template builder and the parser share ONE column table, so a sheet produced by `GET /import/template`
 * always previews and imports without renaming anything. Columns are matched by their header text — in English,
 * Turkish, Arabic or the internal key — never by position: the order in the sheet does not matter and an unknown
 * header is reported instead of silently dropped.
 *
 * Phase 24 (§1, docs/PHASE_24_IMPORT_COLUMNS.md): every column also carries an `aliases` list — the singular/
 * plural and the Turkish/Arabic wording real sheets use (`Note`, `Seri No`, `Ad soyad`). A header that matches
 * nothing is returned as `{ header, suggestion }`, the suggestion being the nearest known header (a singular/plural
 * pair, or a name a slip away — edit distance 2 at most), so "Note → did you mean Notes?" stays distinguishable
 * from a column that is simply not ours (`Rate`, `Price` → no suggestion). Matching is text-based only — case,
 * spaces and underscores do not matter, the column's position never does.
 *
 * Phase 24 §2 (docs/PHASE_24_IMPORT_COLUMNS.md): an asset import is an UPSERT. A row is matched against the
 * existing inventory by `code` → `serialNumber` → `imei` (in that order, inside the sheet's category and its direct
 * subcategories) and, with the default `matchExisting: 'update'`, refreshes the stored record instead of being
 * refused; `matchExisting: 'reject'` keeps the phase-14 refusal (`importCodeExists`). A match on an archived
 * (DISPOSED) asset is still an update, and `restoreArchived: true` flips it back to AVAILABLE. An update never
 * changes the code and never touches assignments, photos, accounts or history; it writes only the cells the sheet
 * fills in, so an empty cell can never blank a stored value. Employees stay create-only — an employee that already
 * exists is a row error (the unique key is full name + department).
 *
 * Phase 24 §3 (card BE-24C): a phone sheet also carries the phone record's own columns — Color, Model, Make and
 * Storage (Renk / Model / Marka / Hafıza, اللون …). They are recognised ONLY when the sheet is imported for a phone
 * category (the same phone-like rule the asset form uses) and they write `phoneDetail`, never a custom field; on any
 * other category the header is reported as an ignored column instead of writing a phone detail onto a monitor. An
 * update refreshes them like any other cell and still never rewrites the IMEI.
 *
 * Phase 24 §4 (card BE-24D): a row with NO Code, NO serial number and NO IMEI has nothing to be matched by, so a
 * second import of the same sheet silently creates it again. It is still a `create` — refusing it would lose the
 * asset — but the preview marks the row `noKey: true`, carries the `importRowNoKey` warning ("no serial or IMEI —
 * this row cannot be matched, so importing it again creates a duplicate") and the summary counts them in
 * `withoutKey`. The opt-in `matchByName: true` (default OFF) adds a second pass: exactly ONE asset of the sheet's
 * category with the same normalised name AND the same room is the row's target (`matchedBy: 'name'`); two or more
 * candidates are never guessed (the row stays a create and says "several assets share this name"). A row that HAS a
 * key never reaches that pass — the key always wins.
 *
 * Phase 27 (accounts sheet): the third type, `accounts`, mirrors the employees path. Kind + Identifier is the
 * database's unique key, so the sheet is an upsert on that pair: an existing account is UPDATED with the cells the
 * row fills in (an empty Password cell keeps the stored password) or SKIPPED when nothing differs — it is never
 * duplicated. A new account needs its password (a row without one is an error). The Password cell is plain text in
 * the file and is encrypted with utils/crypto `encrypt` on the way in; the plaintext never enters the preview, the
 * response, the audit row or a log — the update plan names the changed fields ('password'), never a value. This path
 * touches credentials only: `assetId` and `currentAssignmentId` are never written by an import.
 */
const ExcelJS = require('exceljs');
const prisma = require('../db');
const { badRequest, keyed, fieldError } = require('../utils/errors');
const { ERROR_KEYS: K, errorText } = require('../utils/errorKeys');
const { encrypt, decrypt } = require('../utils/crypto');
const assetSvc = require('./asset.service');

const LANGS = ['en', 'tr', 'ar'];
const CONDITIONS = ['NEW', 'GOOD', 'FAIR', 'POOR', 'DAMAGED', 'DISPOSED'];
/** The DB enum is ACTIVE / ON_LEAVE / LEFT; `INACTIVE` is accepted as an alias of LEFT (the old template wording). */
const EMPLOYEE_STATUSES = ['ACTIVE', 'ON_LEAVE', 'LEFT'];
/** The Account.kind enum, in the order the accounts screen lists it. */
const ACCOUNT_KINDS = ['GMAIL', 'WHATSAPP', 'BITRIX', 'OTHER'];
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
/** An optional user-supplied asset code: letters, digits, dot, dash, underscore. */
const CODE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,49}$/;
const XLSX_MAGIC = 0x504b0304; // "PK\x03\x04" — an .xlsx is a ZIP

/* ───────────────────────────── column tables ───────────────────────────── */

/**
 * Base columns. `inTemplate: false` marks a column that is accepted but not printed in the template (Code is
 * optional — without it the server generates PHN-000123 style codes; with it the duplicate-code check applies).
 *
 * `aliases` (Phase 24) are the extra header texts real sheets use: singular/plural, the owner's own wording and
 * the Turkish/Arabic variants his workbooks already carry. They are compared through `normHeader()` — case,
 * spaces and underscores are irrelevant — and they never make matching positional.
 */
const ASSET_COLUMNS = [
  {
    key: 'name',
    required: true,
    max: 200,
    labels: { en: 'Name', tr: 'Ad', ar: 'الاسم' },
    aliases: [
      'Item',
      'Item name',
      'Asset name',
      'Device',
      'Device name',
      'Cihaz',
      'Cihaz adı',
      'Ürün',
      'Urun',
      'Ürün adı',
      'İsim',
      'Isim',
      'الجهاز',
      'اسم الجهاز',
    ],
  },
  {
    key: 'serialNumber',
    max: 100,
    labels: { en: 'Serial number', tr: 'Seri numarası', ar: 'الرقم التسلسلي' },
    aliases: [
      'Serial',
      'Serial no',
      'Serial number',
      'S/N',
      'SN',
      'Seri',
      'Seri No',
      'Seri numarasi',
      'Seri numarası',
      'الرقم التسلسلى',
      'السيريال',
      'سيريال',
    ],
  },
  { key: 'imei', labels: { en: 'IMEI', tr: 'IMEI', ar: 'IMEI' }, aliases: ['IMEI no', 'IMEI number', 'Imeı'] },
  {
    key: 'condition',
    labels: { en: 'Condition', tr: 'Kondisyon', ar: 'الحالة الفنية' },
    aliases: ['Durum', 'Kondisyon', 'Fiziksel durum', 'الحالة', 'الحالة الفنية'],
  },
  {
    key: 'quantity',
    labels: { en: 'Quantity', tr: 'Adet', ar: 'الكمية' },
    aliases: ['Qty', 'Adet', 'Adet sayısı', 'عدد', 'الكمية'],
  },
  {
    key: 'room',
    labels: { en: 'Room', tr: 'Oda', ar: 'الغرفة' },
    aliases: ['Oda', 'Oda no', 'Oda kodu', 'Lokasyon', 'Location', 'غرفة', 'الغرفة'],
  },
  {
    key: 'notes',
    max: 5000,
    labels: { en: 'Notes', tr: 'Notlar', ar: 'ملاحظات' },
    aliases: [
      'Note',
      'Not',
      'Notu',
      'Notlar',
      'Remark',
      'Remarks',
      'Comment',
      'Comments',
      'Açıklama',
      'Aciklama',
      'ملاحظة',
      'ملاحظات',
      'تعليق',
    ],
  },
  {
    key: 'code',
    max: 50,
    inTemplate: false,
    labels: { en: 'Code', tr: 'Kod', ar: 'الرمز' },
    aliases: ['Asset code', 'Kod', 'Demirbaş kodu', 'Demirbas kodu', 'Stok kodu', 'رمز الأصل', 'الرمز'],
  },
];

/**
 * The phone record's own columns (Phase 24 §3, card BE-24C). `phoneDetail` is not an asset column: it is the
 * structured phone record (IMEI, colour, model, make, storage) the /phones page and the handover receipt read, and
 * until this card a sheet's `Color` / `Model` / `Make` / `Storage` matched nothing and were dropped without a word.
 *
 * They are printed in this table AFTER the base columns but are only ever added to a sheet's column list when the
 * sheet is imported for a phone category (`isPhoneCategory`), see `columnsFor`. `phoneField` is the PhoneDetail
 * column each one writes; `max` mirrors the phone form's own limits (assets.routes.js `phoneBody`), so a value that
 * would be refused by the form is refused here too instead of failing later in Prisma.
 */
const PHONE_COLUMNS = [
  {
    key: 'phoneColor',
    phoneField: 'color',
    max: 50,
    labels: { en: 'Color', tr: 'Renk', ar: 'اللون' },
    aliases: ['Colour', 'Renk', 'اللون'],
  },
  {
    key: 'phoneModel',
    phoneField: 'model',
    max: 100,
    labels: { en: 'Model', tr: 'Model', ar: 'الموديل' },
    aliases: ['Model', 'الموديل', 'الطراز'],
  },
  {
    key: 'phoneMake',
    phoneField: 'make',
    max: 100,
    labels: { en: 'Make', tr: 'Marka', ar: 'العلامة' },
    aliases: ['Brand', 'Marka', 'العلامة', 'الماركة', 'العلامة التجارية'],
  },
  {
    key: 'phoneStorage',
    phoneField: 'storage',
    max: 50,
    labels: { en: 'Storage', tr: 'Hafıza', ar: 'التخزين' },
    aliases: ['Memory', 'Hafıza', 'Hafiza', 'Depolama', 'Depolama alanı', 'التخزين', 'السعة', 'الذاكرة'],
  },
];

const EMPLOYEE_COLUMNS = [
  {
    key: 'fullName',
    required: true,
    max: 150,
    labels: { en: 'Full name', tr: 'Ad soyad', ar: 'الاسم الكامل' },
    aliases: [
      'Name',
      'Fullname',
      'Employee',
      'Employee name',
      'Ad soyad',
      'Adsoyad',
      'Adı soyadı',
      'İsim',
      'Isim',
      'Personel',
      'Personel adı',
      'اسم الموظف',
      'الاسم',
    ],
  },
  {
    key: 'department',
    required: true,
    max: 100,
    labels: { en: 'Department', tr: 'Departman', ar: 'القسم' },
    aliases: ['Dept', 'Team', 'Departman', 'Takım', 'Takim', 'Birim', 'الفريق', 'القسم'],
  },
  {
    key: 'room',
    labels: { en: 'Room', tr: 'Oda', ar: 'الغرفة' },
    aliases: ['Oda', 'Oda no', 'Oda kodu', 'Lokasyon', 'Location', 'غرفة', 'الغرفة'],
  },
  {
    key: 'phoneContact',
    max: 50,
    labels: { en: 'Phone', tr: 'Telefon', ar: 'الهاتف' },
    aliases: [
      'Phone number',
      'Telephone',
      'Tel',
      'Tel no',
      'Telefon no',
      'GSM',
      'Mobile',
      'Cep telefonu',
      'الجوال',
      'رقم الهاتف',
    ],
  },
  {
    key: 'internalEmail',
    max: 200,
    labels: { en: 'Internal email', tr: 'Kurum içi e-posta', ar: 'البريد الإلكتروني الداخلي' },
    aliases: [
      'Email',
      'E-mail',
      'Mail',
      'Eposta',
      'E-posta',
      'Kurum ici e-posta',
      'Kurum içi eposta',
      'البريد الإلكتروني',
      'البريد',
    ],
  },
  {
    key: 'status',
    labels: { en: 'Status', tr: 'Durum', ar: 'الحالة' },
    aliases: ['Durum', 'Çalışma durumu', 'Calisma durumu', 'حالة الموظف'],
  },
  {
    key: 'notes',
    max: 5000,
    labels: { en: 'Notes', tr: 'Notlar', ar: 'ملاحظات' },
    aliases: [
      'Note',
      'Not',
      'Notu',
      'Notlar',
      'Remark',
      'Remarks',
      'Comment',
      'Comments',
      'Açıklama',
      'Aciklama',
      'ملاحظة',
      'ملاحظات',
      'تعليق',
    ],
  },
];

/**
 * The `accounts` sheet (Phase 27). Kind + Identifier is the database's unique key (`@@unique([kind, identifier])`),
 * so these two are the row's identity and the only columns the parser refuses to work without. Password is marked
 * required because the COLUMN must be in the sheet, while a single row may leave the cell empty: that means
 * "keep the stored password" on an update, and on a NEW row it is allowed only for kind=WHATSAPP, which signs in by
 * SMS and whose Password cell holds the optional 2-step PIN (BE-27).
 *
 * `whatsappBackup` / `active` are yes/no cells: `normalizeBoolean()` accepts yes/no, true/false, 1/0, evet/hayır,
 * نعم/لا, so a workbook written in any of the three languages previews. `whatsappBackup` only means anything for a
 * GMAIL account; saying yes on another kind is a row error, not a silent `false`.
 */
const ACCOUNT_COLUMNS = [
  {
    key: 'kind',
    required: true,
    labels: { en: 'Kind', tr: 'Tür', ar: 'النوع' },
    aliases: ['Type', 'Account kind', 'Account type', 'Tip', 'Hesap türü', 'Hesap tipi', 'نوع الحساب'],
  },
  {
    key: 'identifier',
    required: true,
    max: 200,
    labels: { en: 'Identifier', tr: 'Tanımlayıcı', ar: 'المعرّف' },
    aliases: [
      'Login',
      'Username',
      'User name',
      'Account',
      'Address',
      'Number',
      'Hesap',
      'Kullanıcı adı',
      'Kullanici adi',
      'Giriş',
      'Giris',
      'اسم المستخدم',
      'الحساب',
    ],
  },
  {
    key: 'email',
    max: 200,
    labels: { en: 'Email', tr: 'E-posta', ar: 'البريد الإلكتروني' },
    aliases: ['E-mail', 'Mail', 'Eposta', 'E-posta adresi', 'البريد', 'البريد الالكتروني'],
  },
  {
    key: 'password',
    required: true,
    max: 500,
    labels: { en: 'Password', tr: 'Şifre', ar: 'كلمة المرور' },
    aliases: ['Pass', 'Parola', 'Şifre', 'Sifre', 'كلمة السر', 'الرمز السري'],
  },
  {
    key: 'subcategory',
    max: 100,
    labels: { en: 'Subcategory', tr: 'Alt kategori', ar: 'الفئة الفرعية' },
    aliases: ['Sub category', 'Sub-category', 'Alt kategori', 'Alt tür', 'Alt tur', 'الفئة الفرعية'],
  },
  {
    key: 'whatsappBackup',
    labels: { en: 'WhatsApp backup', tr: 'WhatsApp yedeği', ar: 'نسخة واتساب احتياطية' },
    aliases: [
      'WhatsApp backup account',
      'Whatsapp yedek',
      'WhatsApp yedek hesabı',
      'WhatsApp yedegi',
      'WhatsApp',
      'نسخة احتياطية واتساب',
      'واتساب احتياطي',
    ],
  },
  {
    key: 'active',
    labels: { en: 'Active', tr: 'Aktif', ar: 'نشط' },
    aliases: ['Is active', 'Etkin', 'Aktif mi', 'نشط', 'فعال'],
  },
  {
    key: 'notes',
    max: 5000,
    labels: { en: 'Notes', tr: 'Notlar', ar: 'ملاحظات' },
    aliases: [
      'Note',
      'Not',
      'Notu',
      'Notlar',
      'Remark',
      'Remarks',
      'Comment',
      'Comments',
      'Açıklama',
      'Aciklama',
      'ملاحظة',
      'ملاحظات',
      'تعليق',
    ],
  },
];

/** The worksheet each type is filled in. Everything else keeps the phase-14 name `Data`. */
const dataSheetName = (type) => (type === 'accounts' ? 'Accounts' : 'Data');

/** Human-readable text used by the readme sheet and the Data sheet example row. */
const TEXT = {
  en: {
    title: {
      assets: 'Excel import — assets',
      employees: 'Excel import — employees',
      accounts: 'Excel import — accounts',
    },
    categoryLine: (c) => `Category: ${c.name} (code prefix ${c.codePrefix}).`,
    genericNote:
      'This template was generated WITHOUT a category, so it holds the base columns only. The custom columns depend on the category — choose the category and download the template again to get them.',
    bullets: [
      'Fill the "Data" sheet. Row 1 is the header — keep the header texts as they are. Row 2 is a grey example: delete it or type over it.',
      'Every row is CREATED or UPDATED. An asset whose code, serial number or IMEI is already in the system is refreshed with the values in this sheet — never duplicated. Leave a cell empty to keep what is stored; nothing is ever deleted.',
      'Columns are matched by their header text, so the order does not matter. Unknown headers are reported in the preview.',
      'Required columns are marked with *. The "lists" sheet holds the allowed values.',
      'Preview the file first: the server shows every row as create, update, skipped or error before anything is written.',
    ],
    accountsBullets: [
      'Fill the "Accounts" sheet. Row 1 is the header — keep the header texts as they are. Row 2 is a grey example: delete it or type over it.',
      'Every row is CREATED or UPDATED. An account whose Kind + Identifier already exists is refreshed with the values in this sheet — never duplicated. Leave a cell empty to keep what is stored; an empty Password on an existing account keeps the current password.',
      'The Password column is plain text in this file — keep the file private. The password is encrypted when it is imported and is never shown in the preview, in a response or in a log. A new GMAIL / BITRIX / OTHER row needs one; a WHATSAPP row does not (it signs in by SMS, the cell only holds the optional 2-step PIN).',
      'Columns are matched by their header text, so the order does not matter. Unknown headers are reported in the preview.',
      'Required columns are marked with *. The "lists" sheet holds the allowed values.',
      'Preview the file first: the server shows every row as create, update, skipped or error before anything is written.',
    ],
    columnsTitle: 'Columns',
    thColumn: 'Column',
    thRequired: 'Required',
    thWhat: 'What to enter',
    required: 'Required',
    optional: 'Optional',
    customField: (f) =>
      `Custom column of this category (${f.type}${f.required ? ', required' : ''}).` +
      (Array.isArray(f.options) && f.options.length ? ` Allowed: ${f.options.join(', ')}.` : ''),
    exampleNote: 'Grey example row — delete it or type over it',
    conditionList: 'Condition',
    statusList: 'Status',
    kindList: 'Kind',
    yesNoList: 'Yes / No',
    assetColumns: {
      name: 'The asset name, e.g. Samsung Galaxy A12. Up to 200 characters.',
      serialNumber: 'The manufacturer serial number, when the item has one. Up to 100 characters.',
      imei: 'Phones only. 14–17 digits, and it must not be used by another phone yet.',
      condition: `Allowed: ${CONDITIONS.join(', ')}. Leave empty for GOOD.`,
      quantity: 'A whole number 0–100000. Leave empty for 1. Use more than 1 for bulk consumables.',
      room: 'The room code, e.g. TR1. Leave empty when the asset has no fixed location; an unknown code is an error.',
      notes: 'Free text, up to 5000 characters.',
      code: 'Optional column, not printed in this template — add it to use your own asset codes. Without it the server generates the code (e.g. PHN-000123). It must be unique inside the file; a code that already exists is the asset the row updates — an import never changes a code.',
    },
    employeeColumns: {
      fullName: "The employee's full name. Up to 150 characters.",
      department: 'The department (team) name exactly as it exists in the app, e.g. Call Center.',
      room: 'The room code, e.g. TR1. Optional; an unknown code is an error.',
      phoneContact: 'The phone contact. Up to 50 characters.',
      internalEmail: 'The internal e-mail address (must be a valid address).',
      status: `Allowed: ${EMPLOYEE_STATUSES.join(', ')}. Leave empty for ACTIVE. INACTIVE is accepted and saved as LEFT.`,
      notes: 'Free text, up to 5000 characters.',
    },
    accountColumns: {
      kind: `Allowed: ${ACCOUNT_KINDS.join(', ')}. A GMAIL account needs an address as its identifier, a WHATSAPP account a number, a BITRIX / OTHER account its login.`,
      identifier:
        'The address for a GMAIL account, the number for WHATSAPP, the login for BITRIX / OTHER. Up to 200 characters. Kind + identifier identify the account: an existing pair is updated, never duplicated.',
      email: 'Optional. A GMAIL account defaults to its identifier (which must then be an address).',
      password:
        'Plain text in this file, encrypted when imported and never shown again. Required for a new GMAIL / BITRIX / OTHER account; a WHATSAPP account signs in by SMS, so its Password may stay empty (it only holds the optional 2-step PIN). Leave it empty on an existing account to keep the current password.',
      subcategory: 'Free text, up to 100 characters.',
      whatsappBackup:
        'yes / no. Only a GMAIL account can be a WhatsApp backup — "yes" on any other kind is an error. Leave empty for no.',
      active: 'yes / no. Leave empty for yes.',
      notes: 'Free text, up to 5000 characters.',
    },
  },
  tr: {
    title: {
      assets: 'Excel içe aktarma — demirbaşlar',
      employees: 'Excel içe aktarma — personel',
      accounts: 'Excel içe aktarma — hesaplar',
    },
    categoryLine: (c) => `Kategori: ${c.name} (kod öneki ${c.codePrefix}).`,
    genericNote:
      'Bu şablon bir kategori SEÇİLMEDEN oluşturuldu, bu yüzden yalnızca temel sütunları içerir. Özel sütunlar kategoriye bağlıdır — kategoriyi seçip şablonu yeniden indirin.',
    bullets: [
      'Data sayfasını doldurun. 1. satır başlıktır — başlık metinlerini olduğu gibi bırakın. 2. satır gri bir örnektir: silin veya üzerine yazın.',
      'Her satır OLUŞTURULUR veya GÜNCELLENİR. Kodu, seri numarası veya IMEI sistemde zaten varsa demirbaş bu sayfadaki değerlerle yenilenir — asla çoğaltılmaz. Bir hücreyi boş bırakırsanız kayıtlı değer korunur; hiçbir şey silinmez.',
      'Sütunlar başlık metnine göre eşleştirilir; sıraları önemli değildir. Tanınmayan başlıklar önizlemede raporlanır.',
      'Zorunlu sütunlar * ile işaretlidir. "lists" sayfası izin verilen değerleri içerir.',
      'Önce önizleyin: sunucu her satırı oluşturulacak, güncellenecek, atlanacak veya hatalı olarak gösterir; hiçbir şey yazılmadan önce.',
    ],
    accountsBullets: [
      '"Accounts" sayfasını doldurun. 1. satır başlıktır — başlık metinlerini olduğu gibi bırakın. 2. satır gri bir örnektir: silin veya üzerine yazın.',
      'Her satır OLUŞTURULUR veya GÜNCELLENİR. Tür + Tanımlayıcı sistemde zaten varsa hesap bu sayfadaki değerlerle yenilenir — asla çoğaltılmaz. Bir hücreyi boş bırakırsanız kayıtlı değer korunur; mevcut bir hesapta boş Şifre, mevcut şifreyi korur.',
      'Şifre sütunu bu dosyada düz metindir — dosyayı gizli tutun. Şifre içe aktarılırken şifrelenir ve önizlemede, yanıtta veya günlükte asla gösterilmez. Yeni GMAIL / BITRIX / OTHER satırında şifre gerekir; WHATSAPP satırında gerekmez (SMS ile giriş yapar, hücre yalnızca isteğe bağlı 2 adımlı PIN\'i tutar).',
      'Sütunlar başlık metnine göre eşleştirilir; sıraları önemli değildir. Tanınmayan başlıklar önizlemede raporlanır.',
      'Zorunlu sütunlar * ile işaretlidir. "lists" sayfası izin verilen değerleri içerir.',
      'Önce önizleyin: sunucu her satırı oluşturulacak, güncellenecek, atlanacak veya hatalı olarak gösterir; hiçbir şey yazılmadan önce.',
    ],
    columnsTitle: 'Sütunlar',
    thColumn: 'Sütun',
    thRequired: 'Zorunlu',
    thWhat: 'Ne girilecek',
    required: 'Zorunlu',
    optional: 'İsteğe bağlı',
    customField: (f) =>
      `Bu kategorinin özel sütunu (${f.type}${f.required ? ', zorunlu' : ''}).` +
      (Array.isArray(f.options) && f.options.length ? ` İzin verilenler: ${f.options.join(', ')}.` : ''),
    exampleNote: 'Gri örnek satır — silin veya üzerine yazın',
    conditionList: 'Kondisyon',
    statusList: 'Durum',
    kindList: 'Tür',
    yesNoList: 'Evet / Hayır',
    assetColumns: {
      name: 'Demirbaşın adı, örn. Samsung Galaxy A12. En fazla 200 karakter.',
      serialNumber: 'Varsa üretici seri numarası. En fazla 100 karakter.',
      imei: 'Yalnızca telefonlar. 14–17 hane ve başka bir telefonda kullanılmamış olmalı.',
      condition: `İzin verilenler: ${CONDITIONS.join(', ')}. Boş bırakılırsa GOOD.`,
      quantity: '0–100000 arası tam sayı. Boş bırakılırsa 1. Sarf malzemelerinde 1’den büyük değer kullanın.',
      room: 'Oda kodu, örn. TR1. Sabit konumu yoksa boş bırakın; bilinmeyen kod hatadır.',
      notes: 'Serbest metin, en fazla 5000 karakter.',
      code: 'İsteğe bağlı sütun (bu şablonda yok) — kendi demirbaş kodlarınızı kullanmak için ekleyin. Yoksa kodu sunucu üretir (örn. PHN-000123). Dosya içinde benzersiz olmalı; sistemde zaten olan bir kod, satırın güncellediği demirbaştır — içe aktarma bir kodu asla değiştirmez.',
    },
    employeeColumns: {
      fullName: 'Personelin tam adı. En fazla 150 karakter.',
      department: 'Uygulamadaki adıyla departman (takım), örn. Call Center.',
      room: 'Oda kodu, örn. TR1. İsteğe bağlı; bilinmeyen kod hatadır.',
      phoneContact: 'Telefon. En fazla 50 karakter.',
      internalEmail: 'Kurum içi e-posta adresi (geçerli bir adres olmalı).',
      status: `İzin verilenler: ${EMPLOYEE_STATUSES.join(', ')}. Boş bırakılırsa ACTIVE. INACTIVE kabul edilir ve LEFT olarak kaydedilir.`,
      notes: 'Serbest metin, en fazla 5000 karakter.',
    },
    accountColumns: {
      kind: `İzin verilenler: ${ACCOUNT_KINDS.join(', ')}. GMAIL hesabının tanımlayıcısı bir adres, WHATSAPP hesabınınki bir numara, BITRIX / OTHER hesabınınki giriş bilgisidir.`,
      identifier:
        'GMAIL için adres, WHATSAPP için numara, BITRIX / OTHER için giriş bilgisi. En fazla 200 karakter. Tür + Tanımlayıcı hesabı tanımlar: var olan çift güncellenir, asla çoğaltılmaz.',
      email: 'İsteğe bağlı. GMAIL hesabında boş bırakılırsa tanımlayıcı kullanılır (o zaman tanımlayıcı bir adres olmalıdır).',
      password:
        'Bu dosyada düz metin; içe aktarılırken şifrelenir ve bir daha gösterilmez. Yeni GMAIL / BITRIX / OTHER hesabı için zorunlu; WHATSAPP hesabı SMS ile giriş yaptığı için Şifre boş kalabilir (yalnızca isteğe bağlı 2 adımlı PIN\'i tutar). Mevcut hesapta boş bırakılırsa mevcut şifre korunur.',
      subcategory: 'Serbest metin, en fazla 100 karakter.',
      whatsappBackup:
        'evet / hayır. Yalnızca GMAIL hesabı WhatsApp yedeği olabilir — diğer türlerde "evet" hatadır. Boş bırakılırsa hayır.',
      active: 'evet / hayır. Boş bırakılırsa evet.',
      notes: 'Serbest metin, en fazla 5000 karakter.',
    },
  },
  ar: {
    title: {
      assets: 'استيراد Excel — الأصول',
      employees: 'استيراد Excel — الموظفون',
      accounts: 'استيراد Excel — الحسابات',
    },
    categoryLine: (c) => `الفئة: ${c.name} (بادئة الرمز ${c.codePrefix}).`,
    genericNote:
      'أُنشئ هذا القالب دون اختيار فئة، لذا يحوي الأعمدة الأساسية فقط. الأعمدة المخصصة تعتمد على الفئة — اختر الفئة ونزّل القالب مرة أخرى.',
    bullets: [
      'املأ ورقة "Data". الصف الأول هو العناوين — اترك نصوصها كما هي. الصف الثاني مثال رمادي: احذفه أو اكتب فوقه.',
      'كل صف يُنشأ أو يُحدَّث. الأصل الذي يوجد رمزه أو رقمه التسلسلي أو IMEI في النظام يُحدَّث بالقيم في هذه الورقة — ولا يُكرَّر أبدًا. اترك الخلية فارغة للإبقاء على القيمة المحفوظة؛ لا يُحذف أي شيء.',
      'تُطابَق الأعمدة بنص العنوان، لذا ترتيبها غير مهم. العناوين غير المعروفة تُبلَّغ في المعاينة.',
      'الأعمدة الإلزامية معلَّمة بـ *. ورقة "lists" تحوي القيم المسموحة.',
      'اعرض الملف أولًا: يعرض الخادم كل صف كإنشاء أو تحديث أو تخطٍّ أو خطأ قبل كتابة أي شيء.',
    ],
    accountsBullets: [
      'املأ ورقة "Accounts". الصف الأول هو العناوين — اترك نصوصها كما هي. الصف الثاني مثال رمادي: احذفه أو اكتب فوقه.',
      'كل صف يُنشأ أو يُحدَّث. الحساب الذي يوجد نوعه ومعرّفه في النظام يُحدَّث بالقيم في هذه الورقة — ولا يُكرَّر أبدًا. اترك الخلية فارغة للإبقاء على القيمة المحفوظة؛ وكلمة مرور فارغة في حساب موجود تُبقي الكلمة الحالية.',
      'عمود كلمة المرور نص صريح في هذا الملف — احتفظ بالملف سرًا. تُشفَّر كلمة المرور عند الاستيراد ولا تظهر أبدًا في المعاينة أو الاستجابة أو السجل. صف GMAIL / BITRIX / OTHER جديد يحتاج إليها؛ وصف WHATSAPP لا يحتاجها (يسجّل الدخول برسالة SMS، والخلية تحمل رمز PIN الاختياري فقط).',
      'تُطابَق الأعمدة بنص العنوان، لذا ترتيبها غير مهم. العناوين غير المعروفة تُبلَّغ في المعاينة.',
      'الأعمدة الإلزامية معلَّمة بـ *. ورقة "lists" تحوي القيم المسموحة.',
      'اعرض الملف أولًا: يعرض الخادم كل صف كإنشاء أو تحديث أو تخطٍّ أو خطأ قبل كتابة أي شيء.',
    ],
    columnsTitle: 'الأعمدة',
    thColumn: 'العمود',
    thRequired: 'إلزامي',
    thWhat: 'ما يُكتب',
    required: 'إلزامي',
    optional: 'اختياري',
    customField: (f) =>
      `عمود مخصص لهذه الفئة (${f.type}${f.required ? ', إلزامي' : ''}).` +
      (Array.isArray(f.options) && f.options.length ? ` القيم المسموحة: ${f.options.join(', ')}.` : ''),
    exampleNote: 'صف مثال رمادي — احذفه أو اكتب فوقه',
    conditionList: 'الحالة الفنية',
    statusList: 'الحالة',
    kindList: 'النوع',
    yesNoList: 'نعم / لا',
    assetColumns: {
      name: 'اسم الأصل، مثال: Samsung Galaxy A12. بحد أقصى 200 حرف.',
      serialNumber: 'الرقم التسلسلي للشركة المصنّعة إن وُجد. بحد أقصى 100 حرف.',
      imei: 'للهواتف فقط. من 14 إلى 17 رقمًا، ويجب ألا يكون مستخدمًا في هاتف آخر.',
      condition: `القيم المسموحة: ${CONDITIONS.join(', ')}. اتركه فارغًا لـ GOOD.`,
      quantity: 'عدد صحيح من 0 إلى 100000. اتركه فارغًا لـ 1. استخدم قيمة أكبر من 1 للمواد الاستهلاكية.',
      room: 'رمز الغرفة، مثال TR1. اتركه فارغًا إذا لم يكن للأصل موقع ثابت؛ الرمز غير المعروف خطأ.',
      notes: 'نص حر، بحد أقصى 5000 حرف.',
      code: 'عمود اختياري (غير موجود في هذا القالب) — أضفه لاستخدام رموز الأصول الخاصة بك. بدونه يولّد الخادم الرمز (مثال PHN-000123). يجب أن يكون فريدًا داخل الملف؛ والرمز الموجود في النظام هو الأصل الذي يُحدِّثه الصف — لا يغيّر الاستيراد الرمز أبدًا.',
    },
    employeeColumns: {
      fullName: 'الاسم الكامل للموظف. بحد أقصى 150 حرفًا.',
      department: 'اسم القسم (الفريق) كما هو في التطبيق، مثال: Call Center.',
      room: 'رمز الغرفة، مثال TR1. اختياري؛ الرمز غير المعروف خطأ.',
      phoneContact: 'رقم الهاتف. بحد أقصى 50 حرفًا.',
      internalEmail: 'البريد الإلكتروني الداخلي (يجب أن يكون عنوانًا صالحًا).',
      status: `القيم المسموحة: ${EMPLOYEE_STATUSES.join(', ')}. اتركه فارغًا لـ ACTIVE. تُقبل INACTIVE وتُحفظ LEFT.`,
      notes: 'نص حر، بحد أقصى 5000 حرف.',
    },
    accountColumns: {
      kind: `القيم المسموحة: ${ACCOUNT_KINDS.join(', ')}. حساب GMAIL معرّفه عنوان بريد، وحساب WHATSAPP معرّفه رقم، وحساب BITRIX / OTHER معرّفه اسم الدخول.`,
      identifier:
        'العنوان لحساب GMAIL، والرقم لحساب WHATSAPP، واسم الدخول لحساب BITRIX / OTHER. بحد أقصى 200 حرف. النوع + المعرّف يحددان الحساب: الزوج الموجود يُحدَّث ولا يُكرَّر أبدًا.',
      email: 'اختياري. في حساب GMAIL يُستخدم المعرّف افتراضيًا (ويجب حينها أن يكون عنوانًا).',
      password:
        'نص صريح في هذا الملف، يُشفَّر عند الاستيراد ولا يظهر مرة أخرى. إلزامي لحساب GMAIL / BITRIX / OTHER جديد؛ أما حساب WHATSAPP فيسجّل الدخول برسالة SMS، لذا يمكن أن تبقى كلمة المرور فارغة (وهي تحمل رمز PIN الاختياري للتحقق بخطوتين فقط). واتركها فارغة في حساب موجود للإبقاء على كلمة المرور الحالية.',
      subcategory: 'نص حر، بحد أقصى 100 حرف.',
      whatsappBackup:
        'نعم / لا. حساب GMAIL فقط يمكن أن يكون نسخة واتساب احتياطية — و"نعم" على أي نوع آخر خطأ. اتركه فارغًا لـ لا.',
      active: 'نعم / لا. اتركه فارغًا لنعم.',
      notes: 'نص حر، بحد أقصى 5000 حرف.',
    },
  },
};

/* ───────────────────────────── small helpers ───────────────────────────── */

/** Header comparison key: case-insensitive, collapsed spaces, trailing asterisks removed ("Name *" = "name"). */
const norm = (v) =>
  String(v ?? '')
    .replace(/\*+\s*$/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();

/**
 * The header key itself (Phase 24): `norm()` with underscores read as spaces, so a sheet that writes
 * `serial_number` matches the label "Serial number". Cell values keep using `norm()` — this is headers only.
 */
const normHeader = (v) => norm(String(v ?? '').replace(/_/g, ' '));

/**
 * A row-level warning entry (Phase 24 §4): a registry key plus its English text and params, the same identity an
 * error carries, so a client can translate it. There is no column to point at, so `column` is null.
 */
const rowWarning = (key, params) => ({ column: null, message: errorText(key, params), key, params: params ?? {} });

/**
 * Does this category carry a phone detail? There is no phone flag in the schema, so the rule follows the asset
 * form's own (web/src/pages/assets/assetSchema.ts `isPhoneCategory`): the category — or the parent it inherits its
 * columns from — is named after phones. Two differences from that rule, both deliberate: `Headphones` is NOT a
 * phone (it contains "phone" but carries no phoneDetail and no IMEI), and the Turkish/Arabic words count too so a
 * renamed category still works. `Chargers` and its children are excluded for the same reason (a charger legally
 * has a "Model" of its own).
 */
const PHONE_NAME_RE = /phone|telefon|هاتف|جوال/;
const NOT_PHONE_NAME_RE = /headphone|charger|şarj|sarj|شاحن|سماعة|kulaklık|kulaklik/;
function isPhoneCategory(cat) {
  if (!cat) return false;
  if (NOT_PHONE_NAME_RE.test(norm(cat.name))) return false;
  return PHONE_NAME_RE.test(norm(cat.name)) || (cat.parent ? PHONE_NAME_RE.test(norm(cat.parent.name)) : false);
}

const isoDate = (d) =>
  `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;

/** Raw cell value: rich text flattened, formula → its result, hyperlink → its text, Date kept as a Date. */
function cellRaw(cell) {
  const v = cell?.value;
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return v;
  if (typeof v === 'object') {
    if (Array.isArray(v.richText)) return v.richText.map((t) => t.text ?? '').join('');
    if (v.result !== undefined && v.result !== null) return v.result;
    if (typeof v.text === 'string') return v.text;
    return null; // error cells / shapes
  }
  return v;
}

/** Cell as trimmed text. A Date cell reads as YYYY-MM-DD (the date custom-field format). */
function cellText(cell) {
  const v = cellRaw(cell);
  if (v === null) return '';
  if (v instanceof Date) return isoDate(v);
  return String(v).trim();
}

const headerText = (col) => `${col.label}${col.required ? '*' : ''}`;

/**
 * The columns of one sheet: the base columns (all of them when parsing, the template ones when printing), the
 * phone-detail columns when this is a phone sheet, plus one column per custom field of the category, labelled with
 * the field's own label.
 *
 * `phone` is only set by the import path (`analyze`) — the phone columns write `phoneDetail`, so a sheet imported
 * for any other category must not match them: the header falls through to `columns.unknown` and is reported as
 * ignored. The template does not print them either (the phone fields live in the phone form, not in a spreadsheet
 * column list), so `buildTemplate` never asks for them.
 */
function columnsFor({ type, fields = [], lang = 'en', forTemplate, phone }) {
  const table = type === 'assets' ? ASSET_COLUMNS : type === 'accounts' ? ACCOUNT_COLUMNS : EMPLOYEE_COLUMNS;
  const base = table.filter((c) => !forTemplate || c.inTemplate !== false);
  const cols = base.map((c) => ({
    key: c.key,
    kind: 'base',
    def: c,
    label: c.labels[lang] ?? c.labels.en,
    required: !!c.required,
  }));
  if (type === 'assets' && phone)
    for (const c of PHONE_COLUMNS)
      cols.push({ key: c.key, kind: 'base', def: c, label: c.labels[lang] ?? c.labels.en, required: false });
  if (type === 'assets')
    for (const f of fields) cols.push({ key: `cf:${f.id}`, kind: 'field', def: f, label: f.label, required: !!f.required });
  return cols;
}

/** Every header text one column answers to: its three labels, its key, its aliases (and the sheet's label). */
function namesOf(col) {
  if (col.kind === 'field') return [col.def.label, col.def.key, ...(col.def.aliases ?? [])];
  const { en, tr, ar } = col.def.labels ?? {};
  return [en, tr, ar, col.def.key, ...(col.def.aliases ?? []), col.label];
}

/**
 * The names a suggestion may point at: the list above without the internal key. A key is not a header the owner
 * means, and a short one (`name`, `code`) is two edits away from half the words in a sheet — `Rate` must not come
 * back as "did you mean Name?".
 */
const suggestionNamesOf = (col) => namesOf(col).filter((n) => n !== col.def.key);

/** The label a suggestion prints — the column's own name, in the language the sheet was built with. */
const labelOf = (col) => (col.kind === 'field' ? col.def.label : col.label);

/** normalized header → column key. Every name the column answers to matches: labels, key, aliases. */
function headerIndexFor(cols) {
  const index = new Map();
  for (const c of cols) {
    for (const n of namesOf(c)) {
      const k = normHeader(n);
      if (k && !index.has(k)) index.set(k, c.key);
    }
  }
  return index;
}

/**
 * Levenshtein distance: how many single-character edits turn `a` into `b`. Headers are short, so the plain
 * dynamic table costs nothing; a length gap wider than `limit` is rejected before any work.
 */
function editDistance(a, b, limit = Infinity) {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > limit) return limit + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const cur = [i];
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
    }
    prev = cur;
  }
  return prev[b.length];
}

/** The singular/plural forms of one word: "notes"/"note", "quantities"/"quantity", "boxes"/"box". */
function wordForms(word) {
  const forms = new Set([word]);
  if (word.length > 3) {
    if (word.endsWith('ies')) forms.add(`${word.slice(0, -3)}y`);
    if (word.endsWith('es')) forms.add(word.slice(0, -2));
    if (word.endsWith('s')) forms.add(word.slice(0, -1));
  }
  return forms;
}

/**
 * How many edits still read as the same word: one for a short word, two once it is long enough that two edits
 * mean a slip rather than a different word ("Rate"/"Name" are two edits apart and unrelated; "Departmant" /
 * "Department" are one).
 */
const editAllowance = (a, b) => Math.min(2, Math.max(1, Math.floor(Math.min(a.length, b.length) / 3)));

/**
 * "Did you mean" for ONE header that matched nothing: the nearest known header of this sheet, or null.
 *
 * A hit is a singular/plural pair (`Codes` → Code) or a known name within `editAllowance` edits (`Nots` → Notes,
 * "Departmant" → Department). When several columns are close, the smallest distance wins and the first column in
 * table order breaks a tie, so a base column always beats a custom one. `null` means nothing is close: `Rate` and
 * `Price` are reported as ignored columns, never as a mis-spelling of a real one — that is the distinction the
 * preview relies on. An exact known name is skipped: a header that matches is a match, not a suggestion.
 */
function suggestHeader(header, cols) {
  const target = normHeader(header);
  if (!target) return null;
  const targetForms = wordForms(target);
  let best = null;
  for (const col of cols) {
    for (const name of suggestionNamesOf(col)) {
      const known = normHeader(name);
      if (!known || known === target) continue;
      const plural = targetForms.has(known) || wordForms(known).has(target);
      // A plural hit ranks with a one-character slip (1); a two-edit hit (2) only wins when nothing closer exists.
      const allowance = plural ? 1 : editAllowance(target, known);
      const distance = plural ? 1 : editDistance(target, known, allowance);
      if (distance <= allowance && (!best || distance < best.distance)) best = { label: labelOf(col), distance };
    }
  }
  return best ? best.label : null;
}

/* ───────────────────────────── templates ───────────────────────────── */

/** Example value for the grey row of the Data sheet (never written: the readme says to delete or overwrite it). */
function exampleValue(col, t) {
  if (col.kind === 'field') {
    const f = col.def;
    if (f.type === 'number') return 1;
    if (f.type === 'date') return '2026-01-31';
    if (f.type === 'boolean') return 'true';
    if (f.type === 'select') return Array.isArray(f.options) && f.options.length ? String(f.options[0]) : '';
    return `Example ${f.label}`;
  }
  switch (col.key) {
    case 'name':
      return 'Samsung Galaxy A12';
    case 'serialNumber':
      // Not a real serial: since Phase 24 a row that matches an existing serial is an UPDATE, so the grey example
      // row must never point at the seeded inventory by accident.
      return 'EXAMPLE-SERIAL-1';
    case 'imei':
      return '351234567890123';
    case 'condition':
      return 'GOOD';
    case 'quantity':
      return 1;
    case 'room':
      return 'TR1';
    case 'notes':
      return t.exampleNote;
    case 'fullName':
      return 'Sofia Petrova';
    case 'department':
      return 'Call Center';
    case 'phoneContact':
      return '+90 555 000 00 00';
    case 'internalEmail':
      return 'name@clinic.local';
    case 'status':
      return 'ACTIVE';
    case 'kind':
      return 'GMAIL';
    case 'identifier':
      return 'example.backup@gmail.com';
    case 'email':
      return 'example.backup@gmail.com';
    case 'password':
      return 'Example-Pass-1';
    case 'subcategory':
      return 'GMail for WhatsApp backup';
    case 'whatsappBackup':
      return 'yes';
    case 'active':
      return 'yes';
    default:
      return '';
  }
}

function buildDataSheet(wb, cols, { type, t }) {
  const ws = wb.addWorksheet(dataSheetName(type));
  const header = ws.getRow(1);
  cols.forEach((col, i) => {
    const cell = header.getCell(i + 1);
    cell.value = headerText(col);
    cell.font = { bold: true, color: { argb: 'FF1F3864' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFDDEBF7' } };
    cell.alignment = { vertical: 'middle', wrapText: true };
    cell.border = { bottom: { style: 'thin', color: { argb: 'FF8EA9C1' } } };
    ws.getColumn(i + 1).width = Math.min(42, Math.max(14, cell.value.length + 4));
  });
  header.height = 22;
  ws.views = [{ state: 'frozen', ySplit: 1 }];

  const example = ws.getRow(2);
  cols.forEach((col, i) => {
    const cell = example.getCell(i + 1);
    cell.value = exampleValue(col, t);
    cell.font = { italic: true, color: { argb: 'FF9E9E9E' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF2F2F2' } };
  });
  return ws;
}

/**
 * The `lists` sheet: one row per allowed value, the list's name in column A. Returns the row band of every list
 * (used for the dropdowns on the Data sheet).
 */
function buildListsSheet(wb, { type, t, fields }) {
  const ws = wb.addWorksheet('lists');
  ws.getColumn(1).width = 32;
  ws.getColumn(2).width = 28;
  ws.getRow(1).values = ['List', 'Value'];
  ws.getRow(1).font = { bold: true };

  let cursor = 2;
  const ranges = new Map();
  const addList = (name, values) => {
    const start = cursor;
    for (const v of values) {
      ws.getRow(cursor).getCell(1).value = name;
      ws.getRow(cursor).getCell(2).value = v;
      cursor += 1;
    }
    return { start, end: cursor - 1 };
  };

  if (type === 'assets') ranges.set('condition', addList(t.conditionList, CONDITIONS));
  else if (type === 'employees') ranges.set('status', addList(t.statusList, EMPLOYEE_STATUSES));
  else {
    ranges.set('kind', addList(t.kindList, ACCOUNT_KINDS));
    // One list feeds both yes/no columns (WhatsApp backup and Active): the allowed values are identical.
    const yesNo = addList(t.yesNoList, ['yes', 'no']);
    ranges.set('whatsappBackup', yesNo);
    ranges.set('active', yesNo);
  }

  if (type === 'assets')
    for (const f of fields) {
      const options = Array.isArray(f.options) ? f.options.map(String) : [];
      if (f.type === 'select' && options.length) ranges.set(`cf:${f.id}`, addList(f.label, options));
    }
  return { ws, ranges };
}

function buildReadmeSheet(wb, { type, t, cols, extra = [], generic, category }) {
  const ws = wb.addWorksheet('readme');
  ws.columns = [{ width: 32 }, { width: 14 }, { width: 100 }];

  const title = ws.getCell('A1');
  title.value = t.title[type];
  title.font = { bold: true, size: 14, color: { argb: 'FF1F3864' } };
  ws.getRow(1).height = 20;

  let r = 2;
  const line = (text, opts = {}) => {
    ws.mergeCells(`A${r}:C${r}`);
    const cell = ws.getCell(`A${r}`);
    cell.value = text;
    cell.alignment = { vertical: 'top', wrapText: true };
    if (opts.bold) cell.font = { bold: true };
    ws.getRow(r).height = Math.max(15, 15 * Math.ceil(String(text).length / 110));
    r += 1;
  };

  if (category) line(t.categoryLine(category), { bold: true });
  if (generic) line(t.genericNote, { bold: true });
  r += 1;
  // The accounts sheet is named `Accounts` and carries a password column, so its bullets are their own (the others
  // talk about the `Data` sheet and the asset upsert).
  const bullets = type === 'accounts' && t.accountsBullets ? t.accountsBullets : t.bullets;
  for (const b of bullets) line(`• ${b}`);

  r += 1;
  line(t.columnsTitle, { bold: true });
  const th = ws.getRow(r);
  th.getCell(1).value = t.thColumn;
  th.getCell(2).value = t.thRequired;
  th.getCell(3).value = t.thWhat;
  th.eachCell((c) => {
    c.font = { bold: true };
    c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFDDEBF7' } };
  });
  r += 1;

  const notes =
    type === 'assets' ? t.assetColumns : type === 'accounts' ? t.accountColumns : t.employeeColumns;
  // `extra` documents columns that are accepted but not printed (the optional asset Code): the readme still
  // explains them, so a user who adds the column knows the rule.
  for (const col of [...cols, ...extra]) {
    ws.getCell(`A${r}`).value = headerText(col);
    ws.getCell(`B${r}`).value = col.required ? t.required : t.optional;
    ws.getCell(`C${r}`).value = col.kind === 'base' ? notes[col.key] ?? '' : t.customField(col.def);
    ws.getCell(`A${r}`).alignment = { vertical: 'top', wrapText: true };
    ws.getCell(`B${r}`).alignment = { vertical: 'top' };
    ws.getCell(`C${r}`).alignment = { vertical: 'top', wrapText: true };
    r += 1;
  }
  return ws;
}

/**
 * GET /import/template — the .xlsx the owner fills in.
 * @returns {{ buffer: Buffer, filename: string, headers: string[] }}
 */
async function buildTemplate({ type, categoryId, lang = 'en' }) {
  const t = TEXT[lang] ?? TEXT.en;
  let defs = null;
  if (type === 'assets' && categoryId) {
    defs = await assetSvc.fieldDefsFor(categoryId);
    if (!defs) throw keyed.badRequest(K.categoryNotFound, undefined, [{ path: 'categoryId', message: errorText(K.categoryNotFound) }]);
  }
  const fields = defs?.fields ?? [];
  const cols = columnsFor({ type, fields, lang, forTemplate: true });
  // Columns the parser accepts although the template does not print them (assets: the optional Code).
  const docOnly =
    type === 'assets'
      ? columnsFor({ type, fields: [], lang, forTemplate: false }).filter((c) => c.def.inTemplate === false)
      : [];

  const wb = new ExcelJS.Workbook();
  wb.creator = 'handovers-sys';
  wb.created = new Date();
  const data = buildDataSheet(wb, cols, { type, t });
  buildReadmeSheet(wb, {
    type,
    t,
    cols,
    extra: docOnly,
    generic: type === 'assets' && !defs,
    category: defs?.category ?? null,
  });
  const { ranges } = buildListsSheet(wb, { type, t, fields });

  // Dropdowns on the enum columns (and on select custom columns), fed by the lists sheet.
  const dv = (key, listName) => {
    const band = ranges.get(key);
    const col = cols.findIndex((c) => c.key === key);
    if (!band || col < 0) return;
    const letter = data.getColumn(col + 1).letter;
    data.dataValidations.add(`${letter}2:${letter}500`, {
      type: 'list',
      allowBlank: true,
      formulae: [`lists!$B$${band.start}:$B$${band.end}`],
      showErrorMessage: true,
      errorStyle: 'stop',
      errorTitle: listName,
      error: listName,
    });
  };
  if (type === 'assets') dv('condition', t.conditionList);
  else if (type === 'employees') dv('status', t.statusList);
  else {
    dv('kind', t.kindList);
    dv('whatsappBackup', t.yesNoList);
    dv('active', t.yesNoList);
  }
  if (type === 'assets') for (const f of fields) if (ranges.has(`cf:${f.id}`)) dv(`cf:${f.id}`, f.label);

  const buffer = Buffer.from(await wb.xlsx.writeBuffer());
  const categoryPart = defs ? `-${defs.category.codePrefix.replace(/[^A-Za-z0-9._-]/g, '')}` : '';
  const filename =
    type === 'employees'
      ? 'handovers-employees-template.xlsx'
      : type === 'accounts'
        ? 'handovers-accounts-template.xlsx'
        : `handovers-assets${categoryPart}-template.xlsx`;
  return { buffer, filename, headers: cols.map(headerText) };
}

/* ───────────────────────────── reading a filled sheet ───────────────────────────── */

async function loadSheet(buffer, type) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4 || buffer.readUInt32BE(0) !== XLSX_MAGIC)
    throw keyed.badRequest(K.importNotXlsx);
  const wb = new ExcelJS.Workbook();
  try {
    await wb.xlsx.load(buffer);
  } catch {
    throw keyed.badRequest(K.importUnreadable);
  }
  // The accounts template is filled in its own `Accounts` sheet; a renamed sheet still imports (first worksheet).
  const sheet = wb.getWorksheet(dataSheetName(type)) ?? wb.getWorksheet('Data') ?? wb.worksheets[0];
  if (!sheet) throw keyed.badRequest(K.importNoWorksheet);
  return sheet;
}

/** Map header cells → column keys; report unknown headers; refuse a workbook that lacks a required column. */
function mapHeaders(sheet, cols) {
  const index = headerIndexFor(cols);
  const byCol = new Map();
  const headerByKey = new Map();
  const matched = [];
  const unknown = [];
  const seen = new Set();

  const headerRow = sheet.getRow(1);
  for (let i = 1; i <= headerRow.cellCount; i += 1) {
    const raw = cellText(headerRow.getCell(i));
    if (!raw) continue;
    const key = index.get(normHeader(raw));
    if (!key) {
      // `suggestion` is the nearest known header ("Note" → Notes); null for a column that is simply not ours.
      unknown.push({ header: raw, suggestion: suggestHeader(raw, cols) });
      continue;
    }
    if (seen.has(key))
      throw badRequest(errorText(K.importDuplicateColumn, { column: raw }), [
        fieldError('headers', K.importDuplicateColumnDetail, { column: raw }),
      ], { key: K.importDuplicateColumn, params: { column: raw } });
    seen.add(key);
    byCol.set(i, key);
    headerByKey.set(key, raw);
    matched.push(raw);
  }

  const missing = cols.filter((c) => c.required && !seen.has(c.key));
  if (missing.length) {
    const params = { columns: missing.map(headerText).join(', ') };
    throw badRequest(errorText(K.importMissingColumns, params), [fieldError('headers', K.importMissingColumns, params)], {
      key: K.importMissingColumns,
      params,
    });
  }
  return { byCol, headerByKey, matched, unknown };
}

async function loadContext({ type, categoryId }) {
  const rooms = await prisma.room.findMany({ select: { id: true, code: true } });
  const ctx = { roomByCode: new Map(rooms.map((r) => [norm(r.code), r])) };
  if (type === 'accounts') {
    // Kind + Identifier is the DB's unique key (`@@unique([kind, identifier])`): the sheet is matched on exactly
    // that pair. `passwordEnc` is read only to answer "does this row really change anything?" — it is compared
    // server-side and never leaves this context (the preview exposes field NAMES, never a value).
    const accounts = await prisma.account.findMany({
      select: {
        id: true,
        kind: true,
        identifier: true,
        email: true,
        subcategory: true,
        isWhatsAppBackup: true,
        isActive: true,
        notes: true,
        passwordEnc: true,
      },
    });
    ctx.accountByKey = new Map(accounts.map((a) => [`${a.kind}|${norm(a.identifier)}`, a]));
    ctx.fileAccountKeys = new Map(); // "kind|identifier" → row number, to catch duplicates inside the file
    return ctx;
  }
  if (type === 'employees') {
    const [departments, employees] = await Promise.all([
      prisma.departmentTeam.findMany({ select: { id: true, name: true } }),
      prisma.employee.findMany({ select: { fullName: true, departmentTeamId: true } }),
    ]);
    ctx.deptByName = new Map(departments.map((d) => [norm(d.name), d]));
    ctx.existingEmployees = new Set(employees.map((e) => `${norm(e.fullName)}|${e.departmentTeamId}`));
    ctx.fileEmployeeKeys = new Map(); // "name|room" → row number, to catch duplicates inside the file
    return ctx;
  }

  if (!categoryId)
    throw badRequest(errorText(K.importCategoryRequired), [
      fieldError('categoryId', K.importCategoryRequiredDetail),
    ], { key: K.importCategoryRequired });
  const defs = await assetSvc.fieldDefsFor(categoryId);
  if (!defs) throw keyed.badRequest(K.categoryNotFound, undefined, [{ path: 'categoryId', message: errorText(K.categoryNotFound) }]);
  // A sheet is imported for one category, so a row may only refresh an asset of that category or of one of its
  // direct subcategories (they inherit the parent's columns, so the sheet's fields mean the same thing there).
  // An asset of any other category is never written — the sample row's own category must be selected for it.
  const children = await prisma.assetCategory.findMany({ where: { parentId: categoryId }, select: { id: true } });
  const [assets, phones, activeItems] = await Promise.all([
    prisma.asset.findMany({
      select: {
        id: true,
        code: true,
        name: true,
        serialNumber: true,
        condition: true,
        status: true,
        qty: true,
        roomId: true,
        notes: true,
        categoryId: true,
        category: { select: { name: true } },
      },
    }),
    prisma.phoneDetail.findMany({
      select: {
        imei: true,
        asset: {
          select: {
            id: true,
            code: true,
            name: true,
            condition: true,
            status: true,
            categoryId: true,
            category: { select: { name: true } },
          },
        },
      },
    }),
    // An active handover blocks archiving (same rule as DELETE /assets/:id) — and an import never touches it.
    prisma.assignmentItem.findMany({ where: { isActive: true }, select: { assetId: true } }),
  ]);
  ctx.category = defs.category;
  ctx.fields = defs.fields;
  // A phone sheet carries the phone-detail columns (Color/Model/Make/Storage); any other category does not, so the
  // header is reported as ignored instead of writing a phone detail onto a monitor (Phase 24 §3).
  ctx.isPhone = isPhoneCategory(defs.category);
  ctx.matchScope = new Set([categoryId, ...children.map((c) => c.id)]);
  ctx.assetByCode = new Map(assets.map((a) => [a.code, a])); // the unique index is global, so this map is too
  ctx.assetsBySerial = new Map(); // scope only: a serial number is not unique in the database
  ctx.assetsByName = new Map(); // scope only, for the opt-in matchByName pass: normalized name → assets
  for (const a of assets) {
    if (!ctx.matchScope.has(a.categoryId)) continue;
    if (a.serialNumber) {
      const key = norm(a.serialNumber);
      const list = ctx.assetsBySerial.get(key);
      if (list) list.push(a);
      else ctx.assetsBySerial.set(key, [a]);
    }
    // Phase 24 §4: the name index only feeds the opt-in second pass; a row with a key never consults it.
    const nameKey = norm(a.name);
    const named = ctx.assetsByName.get(nameKey);
    if (named) named.push(a);
    else ctx.assetsByName.set(nameKey, [a]);
  }
  ctx.imeiOwners = new Map(phones.map((p) => [p.imei, p.asset])); // imei is unique in the database
  // Which matched assets already own a phone detail: their colour/model/make/storage are UPDATEd, never a second
  // phone record. An asset without one can only get it from a sheet that carries its IMEI (PhoneDetail.imei is
  // required and unique).
  ctx.phoneDetailAssetIds = new Set(phones.map((p) => p.asset.id));
  ctx.assignedIds = new Set(activeItems.map((i) => i.assetId));
  ctx.codesSeen = new Map(); // code → row number
  ctx.serialsSeen = new Map(); // normalized serial → row number
  ctx.imeisSeen = new Map(); // imei → row number
  return ctx;
}

/** yes/no/evet/hayır/نعم… → the literal 'true'/'false' the custom-field coercion expects. */
function normalizeBoolean(text) {
  const t = norm(text);
  if (['true', 'yes', 'y', '1', 'evet', 'doğru', 'dogru', 'نعم', 'صحيح'].includes(t)) return 'true';
  if (['false', 'no', 'n', '0', 'hayır', 'hayir', 'yanlış', 'yanlis', 'لا', 'خطأ'].includes(t)) return 'false';
  return text;
}

function prepareFieldValue(field, text) {
  if (field.type === 'boolean') return normalizeBoolean(text);
  if (field.type === 'number') return text.replace(',', '.');
  return text;
}

/**
 * One asset row: validation plus the upsert decision (Phase 24 §2).
 *
 * @returns {{ values: object, errors: object[], warnings: object[], filled: object, skip: object|null,
 *   match: object|null, matchedBy: string|null, restore: boolean, archive: boolean }}
 *   `values`    the parsed record (what a create writes, or the values an update may write);
 *   `errors`    one entry per invalid cell, as before;
 *   `warnings`  things the sheet says that this row cannot store but that must not block it (a phone column with no
 *               IMEI to hang the phone record on) — shown on the preview row;
 *   `filled`    which cells carried a value — an update writes exactly those and never blanks a stored field
 *               (`condition`/`quantity` left empty also mean "no information", never the create defaults);
 *   `skip`      the row repeats a code/serial/imei that an earlier row of this file already claimed: only the
 *               first row is applied and this one is reported as skipped, not refused;
 *   `match`     the existing asset this row updates — `code` → `serialNumber` → `imei`, in that order. An
 *               explicit Code column is authoritative: when it is present the row never falls through to the
 *               serial. A matched DISPOSED asset is still a match (restored only with `restoreArchived`). With the
 *               opt-in `matchByName` a row that has NO key at all may match by name + room instead;
 *   `noKey`     this row carries no Code, no serial and no IMEI, so a second import cannot find it again — the
 *               preview flags it (Phase 24 §4);
 *   `restore`   this row brings a matched archived asset back to AVAILABLE;
 *   `archive`   the sheet's Condition says DISPOSED on a live asset — the archive button's rule applies.
 */
function validateAssetRow(cells, ctx, rowNumber, opts) {
  const { matchExisting, restoreArchived, matchByName } = opts;
  const errors = [];
  const warnings = [];
  const values = {};
  const custom = {};
  const filled = {};
  let noKey = false;
  let skip = null;
  let match = null;
  let matchedBy = null;
  const text = (key) => cells.get(key)?.text ?? '';
  /** A row error carries its own translatable identity: `{ column, message, key, params }` (Phase 15). */
  const err = (column, key, params) => errors.push({ column: ctx.header(column), message: errorText(key, params), key, params: params ?? {} });
  const errRaw = (column, message) => errors.push({ column: ctx.header(column), message });
  /** A warning never blocks the row: the asset is still created/updated, but the sheet said something it cannot
   *  store (a phone column with no IMEI). The preview shows it on the row. Keyed like a row error so the client
   *  renders the sentence in its own language (`column` stays so "Color: <text>" keeps its prefix). */
  const warn = (column, key, params) =>
    warnings.push({ column: ctx.header(column), message: errorText(key, params), key, params: params ?? {} });

  const name = text('name');
  if (!name) err('name', K.importNameRequired);
  else if (name.length > 200) err('name', K.importNameTooLong);
  else {
    values.name = name;
    filled.name = true;
  }

  // Optional user-supplied code column — the template does not print it, but a sheet that adds it is accepted.
  // The code decides the match when it is present: an existing code is the asset this row updates, a new code is
  // the code of the asset it creates. It is never rewritten.
  const code = text('code');
  const codeGiven = code !== '';
  if (codeGiven) {
    if (code.length > 50) err('code', K.importCodeTooLong);
    else if (!CODE_RE.test(code)) err('code', K.importCodeCharset);
    else if (ctx.codesSeen.has(code))
      skip = { column: 'code', reason: errorText(K.importCodeDuplicateInFile, { code, row: ctx.codesSeen.get(code) }) };
    else {
      ctx.codesSeen.set(code, rowNumber);
      const existing = ctx.assetByCode.get(code);
      if (!existing) {
        values.code = code;
        filled.code = true;
      } else if (!ctx.matchScope.has(existing.categoryId))
        errRaw(
          'code',
          `Code "${code}" belongs to the asset "${existing.name}" in category "${existing.category.name}" — download this sheet for that category.`,
        );
      else if (matchExisting === 'reject') err('code', K.importCodeExists, { code });
      else {
        match = existing;
        matchedBy = 'code';
      }
    }
  }

  const serialNumber = text('serialNumber');
  if (serialNumber.length > 100) err('serialNumber', K.importSerialTooLong);
  else if (!serialNumber) values.serialNumber = null;
  else if (ctx.serialsSeen.has(norm(serialNumber)))
    skip = skip ?? {
      column: 'serialNumber',
      reason: `Serial number "${serialNumber}" appears twice in this file (row ${ctx.serialsSeen.get(norm(serialNumber))})`,
    };
  else {
    ctx.serialsSeen.set(norm(serialNumber), rowNumber);
    values.serialNumber = serialNumber;
    filled.serialNumber = true;
    // No Code column: the serial number is the next thing that identifies an existing asset (a serial is not
    // unique in the database, so an ambiguous one is a row error rather than a guess).
    if (!codeGiven) {
      const candidates = ctx.assetsBySerial.get(norm(serialNumber)) ?? [];
      if (candidates.length > 1)
        errRaw(
          'serialNumber',
          `Serial number "${serialNumber}" matches ${candidates.length} assets (${candidates.map((a) => a.code).join(', ')}) — add the Code column to say which one.`,
        );
      else if (candidates.length === 1) {
        if (matchExisting === 'reject') errRaw('serialNumber', `Serial number "${serialNumber}" already belongs to asset ${candidates[0].code}`);
        else {
          match = candidates[0];
          matchedBy = 'serialNumber';
        }
      }
    }
  }

  // IMEI belongs to the phone record. It never moves between assets: an IMEI owned by another asset is a row
  // error, and an update never rewrites an asset's IMEI (the card's field list has no imei in it).
  const imeiText = text('imei');
  if (imeiText) {
    const imei = imeiText.replace(/[\s-]/g, '');
    if (!/^\d{14,17}$/.test(imei)) err('imei', K.importImeiDigits);
    else if (ctx.imeisSeen.has(imei))
      skip = skip ?? { column: 'imei', reason: errorText(K.importImeiDuplicateInFile, { imei, row: ctx.imeisSeen.get(imei) }) };
    else {
      ctx.imeisSeen.set(imei, rowNumber);
      const owner = ctx.imeiOwners.get(imei);
      if (owner && match && match.id === owner.id) {
        // The matched asset already owns this IMEI: nothing to do.
      } else if (owner) {
        const adoptable = !match && !codeGiven && matchExisting !== 'reject' && ctx.matchScope.has(owner.categoryId);
        if (adoptable) {
          match = owner;
          matchedBy = 'imei';
        } else err('imei', K.importImeiExists, { assetCode: owner.code });
      } else {
        values.imei = imei;
        filled.imei = true;
      }
    }
  } else values.imei = null;

  // Phone detail columns (Phase 24 §3, card BE-24C): Color / Model / Make / Storage are cells of this row only when
  // the sheet was imported for a phone category — `columnsFor` gave them a key there, on any other category the
  // header never reaches `cells` and the preview reports it as an ignored column. An empty cell means "not
  // provided": an update keeps the stored value, it never blanks it.
  const phone = {};
  const phoneCols = [];
  for (const col of PHONE_COLUMNS) {
    const v = text(col.key);
    if (!v) continue;
    if (v.length > col.max) {
      // The phone form's own limit (assets.routes.js `phoneBody`) — better said here than as a 500 from Prisma.
      errRaw(col.key, `${col.labels.en} is too long (max ${col.max} characters)`);
      continue;
    }
    phone[col.phoneField] = v;
    phoneCols.push(col);
  }
  if (phoneCols.length) {
    values.phone = phone;
    // PhoneDetail.imei is required and unique: the phone record can only be written when this row brings an IMEI or
    // the matched asset already owns one. Without either the values cannot be stored — that is reported on the row
    // as a warning, not as an error: refusing the whole asset would lose the phone itself (the owner's own workbook
    // has 12 phones whose IMEI is not known yet, and they must still import).
    const storable = (match && ctx.phoneDetailAssetIds.has(match.id)) || !!values.imei;
    if (storable) for (const col of phoneCols) filled[col.key] = true;
    // Column = the first phone cell the sheet actually filled (Color on the owner's sheet); the sentence itself is a
    // registry key so a Turkish/Arabic client translates it (Phase 24 BE-24E).
    else warn(phoneCols[0].key, K.importPhoneFieldsUnstored);
  }

  const condition = text('condition').toUpperCase();
  if (!condition) values.condition = 'GOOD';
  else if (!CONDITIONS.includes(condition)) err('condition', K.importConditionInvalid, { options: CONDITIONS.join(', ') });
  else {
    values.condition = condition;
    filled.condition = true;
  }

  const qtyCell = cells.get('quantity');
  if (!qtyCell || qtyCell.text === '') values.quantity = 1;
  else {
    const qty = typeof qtyCell.raw === 'number' ? qtyCell.raw : Number(qtyCell.text.replace(',', '.'));
    if (!Number.isInteger(qty) || qty < 0 || qty > 100000) err('quantity', K.importQuantityInvalid);
    else {
      values.quantity = qty;
      filled.quantity = true;
    }
  }

  const roomCode = text('room');
  if (roomCode) {
    const room = ctx.roomByCode.get(norm(roomCode));
    if (!room) err('room', K.importRoomUnknown, { code: roomCode });
    else {
      values.room = room.code;
      values.roomId = room.id;
      filled.room = true;
    }
  } else {
    values.room = null;
    values.roomId = null;
  }

  // Phase 24 §4 (card BE-24D): does this row carry anything an existing asset can be matched by? No Code, no serial
  // number and no IMEI means a second import of the same sheet cannot find this row again and would silently create a
  // duplicate. The row is flagged, never refused — refusing it would lose the asset.
  noKey = !codeGiven && !serialNumber && !imeiText;
  if (noKey && matchByName && matchExisting !== 'reject' && values.name) {
    // The opt-in second pass (default OFF): exactly ONE asset of the sheet's category whose normalized name AND room
    // equal this row's is the asset it refreshes. Two candidates are never guessed — the row stays a create and says
    // why. A row WITH a key never reaches this branch: the key always wins. `reject` turns the pass off too — it
    // promises never to touch an existing asset, and this pass exists to find one.
    const candidates = (ctx.assetsByName.get(norm(values.name)) ?? []).filter(
      (a) => (a.roomId ?? null) === (values.roomId ?? null),
    );
    if (candidates.length === 1) {
      match = candidates[0];
      matchedBy = 'name';
    } else if (candidates.length > 1) warnings.push(rowWarning(K.importNameAmbiguous, { count: candidates.length }));
  }

  const notes = text('notes');
  if (notes.length > 5000) err('notes', K.importNotesTooLong);
  else {
    values.notes = notes || null;
    filled.notes = notes !== '';
  }

  for (const field of ctx.fields) {
    const raw = cells.get(`cf:${field.id}`)?.text ?? '';
    if (!raw) {
      if (field.required) err(`cf:${field.id}`, K.importFieldRequired, { field: field.label });
      continue;
    }
    try {
      custom[field.key] = assetSvc.coerceFieldValue(field, prepareFieldValue(field, raw));
    } catch (e) {
      // The coercion message is asset.service's own (a custom-field rule, not a registry sentence).
      errRaw(`cf:${field.id}`, e.message || String(e));
    }
  }
  values.customFields = custom;

  // The sheet's own Condition says DISPOSED on a live asset: archive it, with the archive button's guardrail —
  // an asset inside an active handover is refused (return it first). Never a delete.
  let archive = false;
  if (match && filled.condition && values.condition === 'DISPOSED' && match.status !== 'DISPOSED') {
    if (ctx.assignedIds.has(match.id)) err('condition', K.assetAssignedReturnFirst);
    else archive = true;
  }
  // restoreArchived: a matched archived asset comes back as AVAILABLE with the sheet's condition. A sheet that
  // still says DISPOSED is not asking for a restore — it keeps the asset archived.
  const restore = !!(match && restoreArchived && match.status === 'DISPOSED' && !(filled.condition && values.condition === 'DISPOSED'));

  return { values, errors, warnings, filled, skip, match, matchedBy, noKey, restore, archive };
}

function validateEmployeeRow(cells, ctx, rowNumber) {
  const errors = [];
  const values = {};
  const text = (key) => cells.get(key)?.text ?? '';
  const err = (column, key, params) => errors.push({ column: ctx.header(column), message: errorText(key, params), key, params: params ?? {} });

  const fullName = text('fullName');
  if (!fullName) err('fullName', K.importFullNameRequired);
  else if (fullName.length > 150) err('fullName', K.importFullNameTooLong);
  else values.fullName = fullName;

  const deptName = text('department');
  const dept = deptName ? ctx.deptByName.get(norm(deptName)) : null;
  if (!deptName) err('department', K.importDepartmentRequired);
  else if (!dept) err('department', K.importDepartmentUnknown, { name: deptName });
  else {
    values.department = dept.name;
    values.departmentTeamId = dept.id;
  }

  const roomCode = text('room');
  if (roomCode) {
    const room = ctx.roomByCode.get(norm(roomCode));
    if (!room) err('room', K.importRoomUnknown, { code: roomCode });
    else {
      values.room = room.code;
      values.roomId = room.id;
    }
  } else values.roomId = null;

  const phoneContact = text('phoneContact');
  if (phoneContact.length > 50) err('phoneContact', K.importPhoneTooLong);
  else values.phoneContact = phoneContact || null;

  const email = text('internalEmail');
  if (email && (email.length > 200 || !EMAIL_RE.test(email))) err('internalEmail', K.importEmailInvalid);
  else values.internalEmail = email || null;

  const status = text('status').toUpperCase();
  if (!status) values.status = 'ACTIVE';
  else if (status === 'INACTIVE') values.status = 'LEFT';
  else if (EMPLOYEE_STATUSES.includes(status)) values.status = status;
  else err('status', K.importStatusInvalid, { options: EMPLOYEE_STATUSES.join(', ') });

  const notes = text('notes');
  if (notes.length > 5000) err('notes', K.importNotesTooLong);
  else values.notes = notes || null;

  // Duplicates inside the file are skipped, not refused: the same person twice is a copy/paste slip, and the
  // first row already carries everything the sheet says. An employee that exists in the database stays a row
  // error — employees are never updated by an import (Phase 24 §2 only upserts assets).
  let skip = null;
  if (values.fullName) {
    const key = `${norm(values.fullName)}|${norm(values.room ?? '')}`;
    if (ctx.fileEmployeeKeys.has(key))
      skip = { column: 'fullName', reason: errorText(K.importEmployeeDuplicateInFile, { name: values.fullName, row: ctx.fileEmployeeKeys.get(key) }) };
    else ctx.fileEmployeeKeys.set(key, rowNumber);
    // The database's own unique key is (fullName, departmentTeamId) — surface it as a row error, not a 409 later.
    if (values.departmentTeamId && ctx.existingEmployees.has(`${norm(values.fullName)}|${values.departmentTeamId}`))
      err('fullName', K.importEmployeeExists, { department: values.department });
  }
  return { values, errors, skip };
}

/**
 * One account row (Phase 27). Kind + Identifier is the database's unique key, so that pair decides the action:
 *
 * @returns {{ values: object, errors: object[], skip: object|null, match: object|null,
 *   plan: { data: object, fields: string[] }|null, filled: object, password: string|null }}
 *   `values`    the parsed record — NEVER carries the password (only the boolean flags and the text columns);
 *   `password`  the plaintext password of this row, kept apart on purpose: the preview never serialises it and the
 *               apply encrypts it. Empty on an update means "keep the stored password";
 *   `match`     the existing account this row updates (kind + identifier, case-insensitive on the identifier);
 *   `plan`      the Prisma `data` of an update — only the cells the row fills that actually differ, plus
 *               `passwordEnc` when the sheet's password is not the stored one. `fields` names them for the preview;
 *   `skip`      the row repeats an account of this same file, or the file changes nothing at all.
 */
function validateAccountRow(cells, ctx, rowNumber) {
  const errors = [];
  const values = {};
  const filled = {};
  let password = null;
  let skip = null;
  let match = null;
  let plan = null;
  const text = (key) => cells.get(key)?.text ?? '';
  const err = (column, key, params) =>
    errors.push({ column: ctx.header(column), message: errorText(key, params), key, params: params ?? {} });

  const kind = text('kind').toUpperCase();
  if (!kind) err('kind', K.importAccountKindRequired);
  else if (!ACCOUNT_KINDS.includes(kind)) err('kind', K.importAccountKindInvalid, { options: ACCOUNT_KINDS.join(', ') });
  else values.kind = kind;

  const identifier = text('identifier');
  if (!identifier) err('identifier', K.importAccountIdentifierRequired);
  else if (identifier.length > 200) err('identifier', K.importAccountIdentifierTooLong);
  else values.identifier = identifier;

  const passwordText = text('password');
  if (passwordText.length > 500) err('password', K.importAccountPasswordTooLong);
  else if (passwordText) {
    password = passwordText; // plaintext; stays on this row object and is encrypted by the apply — never in values
    filled.password = true;
  }

  // Kind + Identifier is the database's unique key: the pair is what a row updates, never a second row.
  if (values.kind && values.identifier) {
    const key = `${values.kind}|${norm(values.identifier)}`;
    match = ctx.accountByKey.get(key) ?? null;
    if (ctx.fileAccountKeys.has(key))
      skip = {
        column: 'identifier',
        reason: errorText(K.importAccountDuplicateInFile, {
          identifier: values.identifier,
          row: ctx.fileAccountKeys.get(key),
        }),
      };
    else ctx.fileAccountKeys.set(key, rowNumber);
  }
  // A new account cannot exist without a password — except a WHATSAPP one, which signs in by SMS and only carries
  // an optional 2-step PIN. On an existing account an empty cell keeps the stored password.
  if (!match && !passwordText && values.kind !== 'WHATSAPP') err('password', K.importAccountPasswordRequired);

  // Email — optional; a GMAIL row defaults to its identifier, which must then be an address. On an update an empty
  // cell keeps the stored email: an import never blanks a column the sheet does not mention.
  const emailText = text('email');
  if (emailText) {
    if (emailText.length > 200 || !EMAIL_RE.test(emailText)) err('email', K.importAccountEmailInvalid);
    else {
      values.email = emailText;
      filled.email = true;
    }
  } else if (values.kind === 'GMAIL') {
    values.email = values.identifier ?? null;
    if (!match) {
      filled.email = true; // the create's default
      if (values.identifier && !EMAIL_RE.test(values.identifier)) err('identifier', K.importAccountIdentifierEmail);
    }
  } else values.email = null;

  // WhatsApp backup — yes / no, only meaningful for a GMAIL account; a non-GMAIL row that says yes is an error.
  const backupText = text('whatsappBackup');
  if (backupText) {
    const yes = normalizeBoolean(backupText);
    if (yes !== 'true' && yes !== 'false') err('whatsappBackup', K.importYesNoInvalid);
    else if (yes === 'true' && values.kind && values.kind !== 'GMAIL') err('whatsappBackup', K.importBackupNotGmail);
    else {
      values.isWhatsAppBackup = yes === 'true';
      filled.whatsappBackup = true;
    }
  } else values.isWhatsAppBackup = false;

  // Active — yes / no, default yes (an empty cell on an update keeps the stored flag).
  const activeText = text('active');
  if (activeText) {
    const yes = normalizeBoolean(activeText);
    if (yes !== 'true' && yes !== 'false') err('active', K.importYesNoInvalid);
    else {
      values.isActive = yes === 'true';
      filled.active = true;
    }
  } else values.isActive = true;

  const subcategory = text('subcategory');
  if (subcategory.length > 100) err('subcategory', K.importAccountSubcategoryTooLong);
  else {
    values.subcategory = subcategory || null;
    filled.subcategory = subcategory !== '';
  }

  const notes = text('notes');
  if (notes.length > 5000) err('notes', K.importNotesTooLong);
  else {
    values.notes = notes || null;
    filled.notes = notes !== '';
  }

  // The UPDATE plan (mirrors the asset `updatePlan`): only the cells this row fills, and only when they differ.
  // The password is compared by decrypting the stored one — a second import of the same sheet must be a `skip`,
  // not a pointless re-encryption. The plaintext is never part of `values`, `plan.fields` names it 'password'.
  if (match) {
    const data = {};
    const fields = [];
    const differs = (a, b) => (a ?? null) !== (b ?? null);
    if (filled.email && differs(values.email, match.email)) {
      data.email = values.email;
      fields.push('email');
    }
    if (filled.subcategory && differs(values.subcategory, match.subcategory)) {
      data.subcategory = values.subcategory;
      fields.push('subcategory');
    }
    if (filled.whatsappBackup && values.isWhatsAppBackup !== match.isWhatsAppBackup) {
      data.isWhatsAppBackup = values.isWhatsAppBackup;
      fields.push('isWhatsAppBackup');
    }
    if (filled.active && values.isActive !== match.isActive) {
      data.isActive = values.isActive;
      fields.push('isActive');
    }
    if (filled.notes && differs(values.notes, match.notes)) {
      data.notes = values.notes;
      fields.push('notes');
    }
    if (password) {
      let same = false;
      try {
        same = decrypt(match.passwordEnc) === password;
      } catch {
        same = false; // an unreadable stored payload is a change, not a refusal
      }
      if (!same) {
        data.passwordEnc = encrypt(password);
        fields.push('password');
      }
    }
    if (fields.length) plan = { data, fields };
    else if (!skip && !errors.length) skip = { column: 'password', reason: errorText(K.importAccountUnchanged) };
  }

  return { values, errors, skip, match, plan, filled, password };
}

/** What the preview shows of the matched account: no `passwordEnc`, no assignment/link internals. */
const accountSummary = (a) => ({
  id: a.id,
  kind: a.kind,
  identifier: a.identifier,
  email: a.email,
  subcategory: a.subcategory,
  isWhatsAppBackup: a.isWhatsAppBackup,
  isActive: a.isActive,
});

/**
 * The UPDATE side of a matched row (Phase 24 §2): the Prisma `data` and the custom-field entries. Shared by the
 * preview (which reports `fields`) and the apply (which writes them).
 *
 * Only the cells the sheet filled are written. An update never changes `code`, never writes the IMEI, and never
 * touches assignments, photos, accounts or history. `status` moves only on a restore (DISPOSED → AVAILABLE) or an
 * archive by the sheet's own DISPOSED condition — an asset living inside an active handover keeps its status.
 */
function updatePlan(ctx, row) {
  const { values, filled, match, restore, archive } = row;
  const data = {};
  if (filled.name) data.name = values.name;
  if (filled.serialNumber) data.serialNumber = values.serialNumber;
  if (filled.quantity) data.qty = values.quantity;
  if (filled.condition) {
    if (restore) {
      data.condition = values.condition; // the sheet's condition, never DISPOSED here
      data.status = 'AVAILABLE';
    } else if (archive) {
      data.condition = 'DISPOSED';
      data.status = 'DISPOSED';
    } else if (match.status !== 'DISPOSED') data.condition = values.condition;
    // else: an archived asset keeps DISPOSED/DISPOSED until restoreArchived asks for it back
  } else if (restore) {
    data.condition = 'GOOD'; // no condition column: a restored asset comes back in the default state
    data.status = 'AVAILABLE';
  }
  if (filled.room) data.roomId = values.roomId;
  if (filled.notes) data.notes = values.notes;
  const entries = ctx.fields
    .filter((f) => values.customFields?.[f.key] !== undefined && values.customFields[f.key] !== null)
    .map((f) => ({ fieldId: f.id, key: f.key, value: values.customFields[f.key] }));
  // The phone record (Phase 24 §3): only the cells the sheet filled — an empty colour column never clears a stored
  // colour, and the IMEI is never part of this plan (an import does not rewrite it).
  const phone = {};
  for (const col of PHONE_COLUMNS)
    if (filled[col.key]) phone[col.phoneField] = values.phone[col.phoneField];
  return {
    data,
    entries,
    phone,
    fields: [...Object.keys(data), ...entries.map((e) => e.key), ...Object.keys(phone).map((f) => `phone.${f}`)],
  };
}

/** A preview row as the client reads it: the internal match/filled/plan objects stay on the server. */
function publicRow(r) {
  const out = { row: r.row, action: r.action, values: r.values, errors: r.errors };
  if (r.warnings?.length) out.warnings = r.warnings;
  if (r.noKey) out.noKey = true;
  if (r.action === 'skipped') out.reason = r.reason;
  if (r.action === 'update') {
    // An accounts row carries `account`, an assets row `asset` — and never any part of the update plan's password.
    if (r.account) out.account = r.account;
    else {
      out.asset = r.asset;
      out.restore = r.restore;
    }
    out.matchedBy = r.matchedBy;
    out.fields = r.fields;
  }
  return out;
}

/** Parse + validate the whole sheet and classify every row. Shared by the preview and the apply so both agree. */
async function analyze({ type, categoryId, buffer, matchExisting, restoreArchived, matchByName }) {
  const opts = {
    matchExisting: matchExisting === 'reject' ? 'reject' : 'update',
    restoreArchived: restoreArchived === true || restoreArchived === 'true',
    // Phase 24 §4: the name pass is opt-in and OFF unless the client explicitly asks for it.
    matchByName: matchByName === true || matchByName === 'true',
  };
  const ctx = await loadContext({ type, categoryId });
  const sheet = await loadSheet(buffer, type);
  const cols = columnsFor({ type, fields: ctx.fields ?? [], lang: 'en', forTemplate: false, phone: ctx.isPhone });
  const { byCol, headerByKey, matched, unknown } = mapHeaders(sheet, cols);
  ctx.header = (key) => headerByKey.get(key) ?? key;

  const rows = [];
  for (let r = 2; r <= sheet.rowCount; r += 1) {
    const row = sheet.getRow(r);
    const cells = new Map();
    let hasValue = false;
    for (const [col, key] of byCol) {
      const cell = row.getCell(col);
      const text = cellText(cell);
      if (text !== '') hasValue = true;
      cells.set(key, { raw: cellRaw(cell), text });
    }
    if (!hasValue) continue; // fully empty row (styled but unused) — not a record
    let parsed;
    if (type === 'assets') parsed = validateAssetRow(cells, ctx, r, opts);
    else if (type === 'accounts') parsed = validateAccountRow(cells, ctx, r);
    else parsed = validateEmployeeRow(cells, ctx, r);
    const entry = { row: r, values: parsed.values, errors: parsed.errors };
    // The plaintext password rides on the internal row only: the apply encrypts it, `publicRow` never emits it.
    if (parsed.password) entry.password = parsed.password;
    if (parsed.warnings?.length) entry.warnings = parsed.warnings;
    if (parsed.errors.length) entry.action = 'error'; // an invalid cell outranks "skipped": it needs fixing
    else if (parsed.skip) {
      entry.action = 'skipped';
      entry.reason = parsed.skip.reason;
    } else if (parsed.match) {
      entry.action = 'update';
      entry.match = parsed.match;
      // Assets report how the row was found (code / serial / imei / name); an accounts row is found by its key.
      entry.matchedBy = type === 'accounts' ? 'kind+identifier' : parsed.matchedBy;
      if (type === 'accounts') {
        entry.account = accountSummary(parsed.match);
        entry.plan = parsed.plan;
        entry.fields = parsed.plan.fields;
      } else {
        const plan = updatePlan(ctx, parsed);
        entry.restore = parsed.restore;
        entry.asset = {
          id: parsed.match.id,
          code: parsed.match.code,
          name: parsed.match.name,
          status: parsed.match.status,
          condition: parsed.match.condition,
        };
        entry.plan = plan;
        entry.fields = plan.fields;
      }
    } else {
      entry.action = 'create';
      // Phase 24 §4: a row with no key is still imported, but the row says what a second import will do. The warning
      // belongs to the CREATE case only — a row matched by name is not going to duplicate anything (matchedBy:'name').
      if (parsed.noKey) entry.warnings = [...(entry.warnings ?? []), rowWarning(K.importRowNoKey)];
    }
    // A row that carries no match key is flagged whatever its class (a name-matched update included): the client can
    // show "no serial or IMEI" next to it. An error row is not flagged — fixing the cell comes first.
    if (parsed.noKey && entry.action !== 'error') entry.noKey = true;
    rows.push(entry);
  }
  return { ctx, rows, matched, unknown, sheet: sheet.name };
}

/* ───────────────────────────── public API ───────────────────────────── */

/**
 * POST /import/preview — what would happen, per row, without writing anything.
 * `columns.matched` holds the headers that mapped to a column; `columns.unknown` holds the ones that did not,
 * each as `{ header, suggestion }` — `suggestion` is the nearest known header of this sheet or null (Phase 24 §1).
 * `summary` counts the row classes: `willCreate`, `willUpdate`, `willRestore` (the part of the updates that
 * brings an archived asset back), `errors` and `skipped` (a row that repeats an earlier row of the same file), and
 * `withoutKey` — the rows with no Code, serial number or IMEI, i.e. the ones a second import cannot match again
 * (omitted when every row carries a key, so a clean sheet keeps the phase-14 summary shape).
 * A row may also carry `warnings` — sheet values it cannot store but that never block it (a phone column with no
 * IMEI, a no-key row): the row is still a create/update, the warning explains what was left out or what the next
 * import will do. `noKey: true` marks a row that has no match key.
 *
 * An accounts row (`type: 'accounts'`) carries `account` instead of `asset` on an update (id, kind, identifier,
 * email, subcategory, isWhatsAppBackup, isActive) and `fields` naming what the row would change — `password` is a
 * name in that list, never a value. A row that changes nothing is `skipped` with its reason.
 *
 * @param {{ type: string, categoryId?: string, buffer: Buffer, matchExisting?: 'update'|'reject',
 *   restoreArchived?: boolean, matchByName?: boolean }} opts
 */
async function preview({ type, categoryId, buffer, matchExisting, restoreArchived, matchByName }) {
  const { ctx, rows, matched, unknown } = await analyze({ type, categoryId, buffer, matchExisting, restoreArchived, matchByName });
  const count = (action) => rows.filter((r) => r.action === action).length;
  const withoutKey = rows.filter((r) => r.noKey).length;
  const summary = {
    rows: rows.length,
    willCreate: count('create'),
    willUpdate: count('update'),
    willRestore: rows.filter((r) => r.action === 'update' && r.restore).length,
    errors: count('error'),
    skipped: count('skipped'),
    // Phase 24 §4. Omitted when there is nothing to say, like `warnings` on a clean apply.
    ...(withoutKey ? { withoutKey } : {}),
  };
  return {
    type,
    category: ctx.category ? { id: ctx.category.id, name: ctx.category.name, codePrefix: ctx.category.codePrefix } : null,
    columns: { matched, unknown },
    rows: rows.map(publicRow),
    summary,
  };
}

async function createAssetRow(tx, ctx, values) {
  const code = values.code ?? (await assetSvc.nextCode(ctx.category.codePrefix, tx));
  const asset = await tx.asset.create({
    data: {
      code,
      categoryId: ctx.category.id,
      name: values.name,
      serialNumber: values.serialNumber ?? null,
      qty: values.quantity ?? 1,
      condition: values.condition ?? 'GOOD',
      status: values.condition === 'DISPOSED' ? 'DISPOSED' : 'AVAILABLE',
      roomId: values.roomId ?? null,
      notes: values.notes ?? null,
      // The phone record, IMEI first (it is required and unique) plus whatever hardware columns the sheet filled.
      ...(values.imei ? { phoneDetail: { create: { imei: values.imei, ...values.phone } } } : {}),
    },
  });
  const entries = [];
  for (const field of ctx.fields) {
    const value = values.customFields?.[field.key];
    if (value !== null && value !== undefined) entries.push({ fieldId: field.id, value });
  }
  await assetSvc.writeCustomFields(tx, asset.id, entries);
  return asset;
}

/**
 * The asset half of an apply: refresh the matched row and write its own audit line. One transaction, one row at
 * a time; nothing is deleted and nothing cascades.
 */
async function updateAssetRow(tx, ctx, r, actor) {
  const plan = r.plan ?? updatePlan(ctx, r);
  const asset = await tx.asset.update({
    where: { id: r.match.id },
    data: plan.data,
    select: { id: true, code: true, status: true, condition: true },
  });
  await assetSvc.writeCustomFields(tx, asset.id, plan.entries);
  // The phone record (Phase 24 §3): the matched asset's own phoneDetail is refreshed in place — an import never
  // rewrites its IMEI. An asset that has no phone record yet gets one from the sheet's IMEI (validation guarantees
  // one is there: PhoneDetail.imei is required).
  if (Object.keys(plan.phone).length) {
    if (ctx.phoneDetailAssetIds.has(asset.id)) await tx.phoneDetail.update({ where: { assetId: asset.id }, data: plan.phone });
    else await tx.phoneDetail.create({ data: { assetId: asset.id, imei: r.values.imei, ...plan.phone } });
  }
  await tx.auditLog.create({
    data: {
      actorId: actor?.id ?? null,
      ip: actor?.ip ?? null,
      action: 'import.update',
      targetType: 'Asset',
      targetId: asset.id,
      meta: { code: asset.code, matchedBy: r.matchedBy, restored: r.restore, fields: plan.fields },
    },
  });
  return asset;
}

/**
 * The accounts half of an apply (Phase 27): create the credential, or refresh the matched one with the plan's
 * `data`. The password is encrypted here — the plaintext only ever lived on the preview row — and the row never
 * touches `assetId` or `currentAssignmentId`: importing an account creates/updates a credential, nothing else.
 */
async function createAccountRow(tx, r) {
  return tx.account.create({
    data: {
      kind: r.values.kind,
      identifier: r.values.identifier,
      email: r.values.email ?? null,
      subcategory: r.values.subcategory ?? null,
      // A WHATSAPP row may leave the Password cell empty (it signs in by SMS): stored as an empty encrypted payload,
      // never a null column — every other path decrypts this field.
      passwordEnc: encrypt(r.password ?? ''),
      isWhatsAppBackup: r.values.kind === 'GMAIL' && r.values.isWhatsAppBackup === true,
      isActive: r.values.isActive !== false,
      notes: r.values.notes ?? null,
    },
    select: { id: true },
  });
}

async function updateAccountRow(tx, r) {
  return tx.account.update({ where: { id: r.match.id }, data: r.plan.data, select: { id: true } });
}

/**
 * POST /import/apply — write the valid rows in one transaction (the whole file, never per row half-way: an
 * unexpected database error rolls the import back and leaves the inventory as it was).
 *
 * Assets: `create` rows become new assets, `update` rows refresh the matched asset (code → serialNumber → imei,
 * plus the opt-in name + room pass for rows that carry no key). `restored` is the part of `updated` that came back
 * from DISPOSED to AVAILABLE. Every changed asset gets its own `import.update` audit row (its `matchedBy` says how
 * it was found, `name` included); the route adds the summary row. Employees are create-only — skipped rows are the
 * ones that repeat an earlier row of the same file. Accounts are an upsert on (kind, identifier): the update plan
 * was built by the preview, so both agree; skipped rows repeat an earlier row of the file or change nothing.
 *
 * @returns {{ created: number, updated: number, restored: number,
 *   errors: Array<{row:number, errors:Array}>, skipped: Array<{row:number, reason:string}>,
 *   warnings: Array<{row:number, warnings:Array}> }}
 */
async function apply({ type, categoryId, buffer, matchExisting, restoreArchived, matchByName, actor }) {
  const { ctx, rows } = await analyze({ type, categoryId, buffer, matchExisting, restoreArchived, matchByName });
  const creates = rows.filter((r) => r.action === 'create');
  const updates = rows.filter((r) => r.action === 'update');
  const errors = rows.filter((r) => r.action === 'error').map(({ row, errors: rowErrors }) => ({ row, errors: rowErrors }));
  const skipped = rows.filter((r) => r.action === 'skipped').map(({ row, reason }) => ({ row, reason }));
  // Rows that were applied but could not store something the sheet said (a phone column with no IMEI): the apply
  // reports them exactly like the preview, so a client that skips the preview still learns about it.
  const warnings = rows.filter((r) => r.warnings?.length).map(({ row, warnings: rowWarnings }) => ({ row, warnings: rowWarnings }));

  if (creates.length || updates.length) {
    await prisma.$transaction(
      async (tx) => {
        for (const r of creates) {
          if (type === 'assets') await createAssetRow(tx, ctx, r.values);
          else if (type === 'accounts') await createAccountRow(tx, r);
          else
            await tx.employee.create({
              data: {
                fullName: r.values.fullName,
                departmentTeamId: r.values.departmentTeamId,
                roomId: r.values.roomId ?? null,
                phoneContact: r.values.phoneContact ?? null,
                internalEmail: r.values.internalEmail ?? null,
                status: r.values.status ?? 'ACTIVE',
                notes: r.values.notes ?? null,
              },
            });
        }
        for (const r of updates) {
          if (type === 'accounts') await updateAccountRow(tx, r);
          else await updateAssetRow(tx, ctx, r, actor);
        }
      },
      { timeout: 60000, maxWait: 15000 },
    );
  }
  return {
    created: creates.length,
    updated: updates.length,
    restored: updates.filter((r) => r.restore).length,
    errors,
    skipped,
    // Omitted when there is nothing to say, so a caller that compares the payload of a clean import keeps the
    // phase-14 shape.
    ...(warnings.length ? { warnings } : {}),
  };
}

module.exports = { buildTemplate, preview, apply, LANGS, columnsFor, suggestHeader };
