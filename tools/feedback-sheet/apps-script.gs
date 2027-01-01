/**
 * Vriddhi Lesson Studio: lesson feedback → Google Sheet.
 *
 * Paste into Extensions → Apps Script of the feedback spreadsheet. Setup steps
 * are in docs/FEEDBACK-SHEET.md.
 *
 * The server (submitLessonFeedback) posts { token, row }. The row has 8 fields in
 * the order of HEADERS below. Students never reach this script directly.
 */
const HEADERS = [
  'Received (UTC)', 'Lesson ID', 'Topic', 'Subject', 'Programme', 'Semester', 'Rating (1-5)', 'Suggestion',
];

function doPost(e) {
  const body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
  const expected = PropertiesService.getScriptProperties().getProperty('FEEDBACK_TOKEN');
  if (!expected || body.token !== expected) return reply({ ok: false, error: 'unauthorised' });
  const row = body.row;
  if (!Array.isArray(row) || row.length !== HEADERS.length) return reply({ ok: false, error: 'bad row' });

  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheets()[0];
  if (sheet.getLastRow() === 0) sheet.appendRow(HEADERS);
  // Text that starts with = + - or @ would run as a formula in the sheet.
  // Prefix it with an apostrophe so it is stored as plain text.
  sheet.appendRow(row.map(neutralise));
  return reply({ ok: true });
}

function neutralise(value) {
  if (typeof value === 'string' && /^[=+\-@]/.test(value)) return "'" + value;
  return value;
}

function reply(object) {
  return ContentService.createTextOutput(JSON.stringify(object)).setMimeType(ContentService.MimeType.JSON);
}
