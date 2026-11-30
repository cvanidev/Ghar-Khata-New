// ============================================================
// GHAR-KHATA V7 — GOOGLE SHEETS BACKEND
// Individual record upsert/delete; no full-Ledger replacement.
// ============================================================

// Set this to the same new secret entered in the app's token prompt.
const SECRET_TOKEN = 'REPLACE_WITH_YOUR_NEW_SECRET_TOKEN';
const SPREADSHEET_ID = '1M8XJHm0cSxrumZR9r-CV-SKKZAGG9hstwmBrUeLwlhA';
const LEDGER_SHEET = 'Ledger';
const CONFIG_SHEET = 'Config';
const DELETED_SHEET = '_Deleted';
const LEDGER_HEADERS = ['ID', 'Date', 'Name', 'Category', 'Qty', 'Unit', 'Amount', 'Status', 'Comment', 'Contributor', 'ContributionPercent', 'LastModified'];

function doGet(e) {
  if (!isAuthorized_(e)) return json_({ error: 'Unauthorized access' });
  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(15000);
    const ss = SpreadsheetApp.openById(SPREADSHEET_ID);
    const ledger = getOrCreateSheet_(ss, LEDGER_SHEET);
    ensureLedgerHeaders_(ledger);
    const values = ledger.getDataRange().getValues();
    const headers = values.length ? values[0].map(h => String(h || '').trim()) : LEDGER_HEADERS;
    const inventory = [];

    for (let r = 1; r < values.length; r++) {
      const row = values[r];
      if (!row[0]) continue;
      const item = {};
      headers.forEach((header, c) => {
        if (!header) return;
        let value = row[c];
        if (header.toLowerCase() === 'date' && value instanceof Date) value = value.toISOString();
        item[header.toLowerCase()] = value;
      });
      item.id = String(item.id || '');
      item.share = Number(item.contributionpercent || 0);
      item.lastModified = Number(item.lastmodified || 0);
      inventory.push(item);
    }

    const configSheet = getOrCreateSheet_(ss, CONFIG_SHEET);
    const configRaw = configSheet.getRange(1, 1).getValue();
    let config = null;
    if (configRaw) {
      try { config = JSON.parse(configRaw); }
      catch (error) { throw new Error('Config sheet contains invalid JSON: ' + error.message); }
    }

    const deletedSheet = getOrCreateDeletedSheet_(ss);
    const deletedIds = deletedSheet.getLastRow() > 1
      ? deletedSheet.getRange(2, 1, deletedSheet.getLastRow() - 1, 1).getDisplayValues().flat().filter(Boolean)
      : [];

    return json_({ inventory: inventory, config: config, deletedIds: deletedIds });
  } catch (error) {
    return json_({ error: String(error) });
  } finally {
    if (lock.hasLock()) lock.releaseLock();
  }
}

function doPost(e) {
  if (!isAuthorized_(e)) return json_({ status: 'error', message: 'Unauthorized access' });
  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(15000);
    const payload = JSON.parse((e.postData && e.postData.contents) || '{}');
    const ss = SpreadsheetApp.openById(SPREADSHEET_ID);

    if (payload.action === 'upsert') {
      if (!payload.item || !payload.item.id) throw new Error('Upsert requires an item with an ID.');
      upsertLedgerItem_(ss, payload.item);
      removeTombstone_(getOrCreateDeletedSheet_(ss), String(payload.item.id));
      return json_({ status: 'success', action: 'upsert', id: String(payload.item.id) });
    }

    if (payload.action === 'delete') {
      if (!payload.id) throw new Error('Delete requires an ID.');
      const id = String(payload.id);
      deleteLedgerItem_(ss, id);
      addTombstone_(getOrCreateDeletedSheet_(ss), id);
      return json_({ status: 'success', action: 'delete', id: id });
    }

    // Configuration is stored separately. Ledger snapshots are intentionally
    // not accepted, preventing one device from replacing another device's data.
    if (payload.config && typeof payload.config === 'object') {
      const configSheet = getOrCreateSheet_(ss, CONFIG_SHEET);
      configSheet.getRange(1, 1).setValue(JSON.stringify(payload.config));
      return json_({ status: 'success', action: 'config' });
    }

    throw new Error('Unsupported request. Use upsert, delete, or config.');
  } catch (error) {
    return json_({ status: 'error', message: String(error) });
  } finally {
    if (lock.hasLock()) lock.releaseLock();
  }
}

function isAuthorized_(e) {
  return Boolean(e && e.parameter && e.parameter.token === SECRET_TOKEN && SECRET_TOKEN !== 'REPLACE_WITH_YOUR_NEW_SECRET_TOKEN');
}

function upsertLedgerItem_(ss, item) {
  const sheet = getOrCreateSheet_(ss, LEDGER_SHEET);
  ensureLedgerHeaders_(sheet);
  const id = String(item.id);
  const lastRow = sheet.getLastRow();
  let targetRow = 0;

  if (lastRow > 1) {
    const ids = sheet.getRange(2, 1, lastRow - 1, 1).getDisplayValues().flat();
    const found = ids.findIndex(value => String(value) === id);
    if (found !== -1) targetRow = found + 2;
  }
  if (!targetRow) targetRow = Math.max(2, lastRow + 1);

  const dateValue = item.date ? new Date(item.date) : '';
  if (dateValue && isNaN(dateValue.getTime())) throw new Error('Invalid transaction date for ID ' + id);

  const row = [[
    id,
    dateValue,
    item.name || '',
    item.category || item.cat || '',
    item.qty === '' || item.qty === null || item.qty === undefined ? '' : Number(item.qty),
    item.unit || '',
    Number(item.amount) || 0,
    item.status || 'Delivered',
    item.comment || '',
    item.contributor || 'Self',
    Number(item.share ?? item.contributionpercent ?? 0),
    Number(item.lastModified) || Date.now()
  ]];
  sheet.getRange(targetRow, 1, 1, LEDGER_HEADERS.length).setValues(row);
}

function deleteLedgerItem_(ss, id) {
  const sheet = getOrCreateSheet_(ss, LEDGER_SHEET);
  ensureLedgerHeaders_(sheet);
  const lastRow = sheet.getLastRow();
  if (lastRow <= 1) return;
  const ids = sheet.getRange(2, 1, lastRow - 1, 1).getDisplayValues().flat();
  for (let i = ids.length - 1; i >= 0; i--) {
    if (String(ids[i]) === id) sheet.deleteRow(i + 2);
  }
}

function ensureLedgerHeaders_(sheet) {
  if (sheet.getLastRow() === 0) {
    sheet.getRange(1, 1, 1, LEDGER_HEADERS.length).setValues([LEDGER_HEADERS]);
    return;
  }
  const current = sheet.getRange(1, 1, 1, Math.max(sheet.getLastColumn(), LEDGER_HEADERS.length)).getValues()[0];
  LEDGER_HEADERS.forEach((header, index) => {
    if (!current[index]) sheet.getRange(1, index + 1).setValue(header);
  });
}

function getOrCreateSheet_(ss, name) {
  return ss.getSheetByName(name) || ss.insertSheet(name);
}

function getOrCreateDeletedSheet_(ss) {
  const sheet = getOrCreateSheet_(ss, DELETED_SHEET);
  if (sheet.getLastRow() === 0) sheet.getRange(1, 1, 1, 2).setValues([['ID', 'DeletedAt']]);
  return sheet;
}

function addTombstone_(sheet, id) {
  const lastRow = sheet.getLastRow();
  if (lastRow > 1) {
    const ids = sheet.getRange(2, 1, lastRow - 1, 1).getDisplayValues().flat();
    if (ids.some(value => String(value) === id)) return;
  }
  sheet.appendRow([id, new Date()]);
}

function removeTombstone_(sheet, id) {
  const lastRow = sheet.getLastRow();
  if (lastRow <= 1) return;
  const ids = sheet.getRange(2, 1, lastRow - 1, 1).getDisplayValues().flat();
  for (let i = ids.length - 1; i >= 0; i--) {
    if (String(ids[i]) === id) sheet.deleteRow(i + 2);
  }
}

function json_(data) {
  return ContentService.createTextOutput(JSON.stringify(data))
    .setMimeType(ContentService.MimeType.JSON);
}
