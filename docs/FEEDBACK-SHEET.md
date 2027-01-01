# Lesson feedback → Google Sheet

Students rate each lesson (1 to 5 stars) and may leave a suggestion. Each row goes to
your Google Sheet through a small Apps Script. The sheet stays private, so it is not embedded
on the site: embedding would show every student's response to anyone with the page, and an
editable link would let them change the data.

## One-time setup (about 10 minutes)

1. **Open your sheet** (the one you shared with me). Keep its sharing private:
   *Share → General access → Restricted*. Only you and people you add can see it.
2. **Add the script.** In the sheet, open *Extensions → Apps Script*. Delete the starter code and paste
   the contents of `tools/feedback-sheet/apps-script.gs`. Save.
3. **Set a token.** In Apps Script, open *Project Settings → Script properties → Add script property*.
   Name: `FEEDBACK_TOKEN`. Value: a long random string (at least 32 characters). Keep it secret.
4. **Deploy the web app.** *Deploy → New deployment → Web app*.
   - Execute as: **Me**
   - Who has access: **Anyone** (the server calls it; students never do)
   Copy the **Web app URL** (ends in `/exec`). Authorise the script when asked.
5. **Give the URL and token to Firebase** (PowerShell, in the repository folder):

   ```powershell
   firebase functions:secrets:set FEEDBACK_SHEET_URL --project vriddhi-studio
   # paste the /exec URL when prompted

   firebase functions:secrets:set FEEDBACK_SHEET_TOKEN --project vriddhi-studio
   # paste the same token from step 3
   ```

6. **Deploy the functions.** Secrets must exist before the functions deploy, or the deploy fails:

   ```powershell
   firebase deploy --only functions --project vriddhi-studio --non-interactive
   ```

## Checking it works

Open a lesson as a signed-in learner, rate it, and submit. A row should appear in the sheet within a
few seconds. If the student sees "Could not save your feedback", the sheet did not confirm the row. Check the
token and the deployment URL, then look at the logs:

```powershell
firebase functions:log --only submitLessonFeedback --project vriddhi-studio --lines 50
```

## What is stored

Timestamp, lesson ID, topic, subject, programme, semester, rating and suggestion. No name, email or user ID
is sent to the sheet. The server keeps one small record per learner per lesson, so a repeat submission
does not create a second row.

## Changing the sheet later

If you replace the sheet, paste the script into the new sheet, deploy it again, and set the new URL with
`firebase functions:secrets:set FEEDBACK_SHEET_URL`. Existing rows are not moved.
